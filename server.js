import { createServer } from "node:http";
import fs from "node:fs/promises";
import next from "next";
import mongoose from "mongoose";
import { Server } from "socket.io";
import { MONGODB_URI, PORT, MEDIA_DIR } from "./lib/config.js";
import { Channel, Category, Video, Settings, getSettings, QUALITIES, RATE_LIMITS, SYNC_HOURS, DELETE_DAYS, KEEP_COUNTS } from "./lib/models.js";
import { serveMedia, mediaDir, channelDir } from "./lib/media.js";
import { startQueue, enqueue, cancel, progress, stopRunning, wakeWaiting, resume } from "./lib/queue.js";
import { startSync, followChannel, checkChannel } from "./lib/sync.js";
import { startCleanup, runCleanup, storage } from "./lib/cleanup.js";
import { videoIdOf, channelShortsOf, watchUrl, probe, videoFields, channelInfo, channelVideos, isBotCheck, isMembersOnly } from "./lib/youtube.js";
import { startProfiles } from "./lib/profiles.js";

const dev = process.argv.includes("--dev");
const app = next({ dev });

const ORDER = { order: 1, createdAt: 1 };
const categoryName = (name) => String(name || "").trim().slice(0, 40);
const validId = (id) => mongoose.isValidObjectId(id);

const videoWire = (v) => ({
  id: String(v._id),
  ytId: v.ytId,
  url: v.url,
  title: v.title,
  description: v.description,
  duration: v.duration,
  uploadedAt: v.uploadedAt ? new Date(v.uploadedAt).getTime() : 0,
  savedAt: new Date(v.createdAt).getTime(),
  channel: String(v.channel),
  category: v.category ? String(v.category) : "",
  status: v.status,
  error: v.error,
  retryAt: v.retryAt ? new Date(v.retryAt).getTime() : 0,
  // waiting because YouTube took us for a bot, not because the connection dropped
  slowedDown: v.status === "waiting" && isBotCheck(v.error),
  membersOnly: v.status === "failed" && isMembersOnly(v.error),
  size: v.size,
  watchedAt: v.watchedAt ? new Date(v.watchedAt).getTime() : 0,
  position: v.position || 0,
  short: !!v.short,
  progress: progress.get(String(v._id)),
});

async function library() {
  const [videos, channels, categories] = await Promise.all([
    Video.find().sort({ createdAt: -1 }).lean(),
    Channel.find().sort({ name: 1 }).lean(),
    Category.find().sort(ORDER).lean(),
  ]);
  return {
    videos: videos.map(videoWire),
    // version: changes when the channel is refreshed, so the browser loads the new avatar
    channels: channels.map((c) => ({
      id: String(c._id),
      name: c.name,
      url: c.url,
      avatar: !!c.avatar,
      follow: !!c.follow,
      checkedAt: c.checkedAt ? new Date(c.checkedAt).getTime() : 0,
      version: new Date(c.updatedAt).getTime(),
    })),
    categories: categories.map((c) => ({ id: String(c._id), name: c.name })),
  };
}

async function writeAvatar(channel, src) {
  const res = await fetch(src);
  if (!res.ok) throw new Error(`avatar ${res.status}`);
  const dir = channelDir(channel._id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(`${dir}/avatar.jpg`, Buffer.from(await res.arrayBuffer()));
}

// Saves the channel's profile picture next to the videos; the letter avatar stays if it can't.
async function saveAvatar(channel) {
  if (!channel.url) return false;
  const { avatar } = await channelInfo(channel.url);
  if (!avatar) return false;
  await writeAvatar(channel, avatar);
  await Channel.updateOne({ _id: channel._id }, { avatar: true });
  return true;
}

// Reads the channel again from YouTube: its name, link and profile picture, and for a followed
// channel its new uploads ({ queued }).
async function refreshChannel(id) {
  const channel = validId(id) && (await Channel.findById(id).lean());
  if (!channel?.url) return { error: "This channel has no YouTube link to read from." };
  const info = await channelInfo(channel.url).catch((err) => ({ error: err.message }));
  if (info.error) return { error: `Couldn't read the channel: ${info.error}` };
  const saved = info.avatar && (await writeAvatar(channel, info.avatar).then(() => true, () => false));
  const update = { avatar: !!saved || channel.avatar };
  if (info.name) update.name = info.name;
  if (info.url) update.url = info.url;
  // touch updatedAt even when nothing changed, so a new picture under the same name shows up
  await Channel.updateOne({ _id: channel._id }, { ...update, updatedAt: new Date() });
  if (!channel.follow) return {};
  return checkChannel({ ...channel, ...update }).catch((err) => ({ error: `Couldn't look for new uploads: ${err.message}` }));
}

async function addVideo({ url, category }) {
  if (channelShortsOf(url)) return addChannelShorts({ url: channelShortsOf(url), category });
  const ytId = videoIdOf(url);
  if (!ytId) return { error: "Paste a YouTube video, Short or channel Shorts link." };
  if (await Video.exists({ ytId })) return { error: "This video is already in your library." };

  const info = await probe(ytId).catch((err) => ({ error: err.message }));
  if (info.error) return { error: `Couldn't read that video: ${info.error}` };
  if (info.is_live) return { error: "Live streams can't be saved while they're live." };

  const channel = await Channel.findOneAndUpdate(
    { ytId: info.channel_id || info.uploader_id || "unknown" },
    { name: info.channel || info.uploader || "Unknown channel", url: info.channel_url || info.uploader_url || "" },
    { upsert: true, new: true },
  );
  if (!channel.avatar) avatarQueue.push(channel);
  const fields = videoFields(info);
  // a youtube.com/shorts/… link is a Short even when yt-dlp doesn't say so
  if (/\/shorts\//.test(String(url))) fields.short = true;
  const video = await Video.create({
    ytId,
    url: watchUrl(ytId),
    ...fields,
    channel: channel._id,
    category: validId(category) ? category : undefined,
  });
  return { id: String(video._id) };
}

const TABS = ["videos", "shorts"];

// The channel's uploads on YouTube (its videos or its Shorts), each marked with whether it's already in the library.
async function browseChannel({ id, tab }) {
  if (!TABS.includes(tab)) return { error: "Unknown channel tab." };
  const channel = validId(id) && (await Channel.findById(id).lean());
  if (!channel?.url) return { error: "This channel has no YouTube link to read from." };
  const listed = await channelVideos(channel.url, tab).catch((err) => ({ error: err.message }));
  // a channel that never posted a Short has no Shorts tab at all
  if (/does not have a \w+ tab/.test(listed.error || "")) return { videos: [] };
  if (listed.error) return { error: `Couldn't read the channel: ${listed.error}` };
  const uploads = listed.videos;
  const saved = new Set((await Video.find({ ytId: { $in: uploads.map((u) => u.ytId) } }, { ytId: 1 }).lean()).map((v) => v.ytId));
  return { videos: uploads.map((u) => ({ ...u, saved: saved.has(u.ytId) })) };
}

// Queues the picked uploads of a channel; details are read when each one's turn comes.
// shorts: picked from the channel's Shorts tab.
async function addFromChannel({ channel: id, videos, category, shorts }) {
  const channel = validId(id) && (await Channel.findById(id).lean());
  if (!channel) return { error: "This channel no longer exists." };
  return queueUploads(channel, videos, { category, shorts });
}

// A pasted youtube.com/@name/shorts link: every Short of the channel that isn't saved yet.
async function addChannelShorts({ url, category }) {
  const listed = await channelVideos(url, "shorts").catch((err) => ({ error: err.message }));
  if (/does not have a \w+ tab/.test(listed.error || "")) return { error: "This channel has no Shorts." };
  if (listed.error) return { error: `Couldn't read the channel: ${listed.error}` };
  if (!listed.channel.ytId) return { error: "Couldn't tell which channel this is." };
  const channel = await Channel.findOneAndUpdate(
    { ytId: listed.channel.ytId },
    { name: listed.channel.name || "Unknown channel", url: listed.channel.url || url },
    { upsert: true, new: true },
  );
  if (!channel.avatar) avatarQueue.push(channel);
  const res = await queueUploads(channel, listed.videos, { category, shorts: true });
  // channel: so profiles (lib/profileGate.js) can give a profile the Shorts another one saved
  if (!res.ids.length) return { error: "All of this channel's Shorts are already in your library.", channel: String(channel._id) };
  return { ...res, channel: String(channel._id) };
}

// Adds the uploads that aren't saved yet to the queue; details are read when each one's turn comes.
async function queueUploads(channel, videos, { category, shorts }) {
  // members-only videos can't be downloaded, so they're never queued
  const picked = (Array.isArray(videos) ? videos : []).filter((v) => videoIdOf(v?.ytId) === v.ytId && !v.membersOnly);
  const saved = new Set((await Video.find({ ytId: { $in: picked.map((v) => v.ytId) } }, { ytId: 1 }).lean()).map((v) => v.ytId));
  const fresh = picked.filter((v) => !saved.has(v.ytId));
  const created = await Video.insertMany(
    fresh.map((v) => ({
      ytId: v.ytId,
      url: watchUrl(v.ytId),
      title: String(v.title || v.ytId).slice(0, 300),
      duration: Number(v.duration) || 0,
      channel: channel._id,
      category: validId(category) ? category : undefined,
      short: !!shorts,
      needsProbe: true,
    })),
  );
  return { ids: created.map((v) => String(v._id)) };
}

async function removeVideo(id) {
  const video = await Video.findByIdAndDelete(id).lean();
  if (!video) return;
  cancel(id);
  await fs.rm(mediaDir(id), { recursive: true, force: true });
  // a channel lives only as long as one of its videos does, or while it's followed
  if (await Video.exists({ channel: video.channel })) return;
  if (await Channel.exists({ _id: video.channel, follow: true })) return;
  await Channel.deleteOne({ _id: video.channel });
  await fs.rm(channelDir(video.channel), { recursive: true, force: true });
}

// Stops and removes a channel's downloads that haven't finished (queued, waiting or downloading),
// so the queue moves on to other channels; they can be picked again later with Get videos.
async function stopChannel(id) {
  if (!validId(id)) return { removed: 0 };
  const pending = await Video.find({ channel: id, status: { $in: ["queued", "waiting", "downloading"] } }, { _id: 1 }).lean();
  for (const v of pending) await removeVideo(String(v._id));
  return { removed: pending.length };
}

// Channel avatars are fetched one after another in the background, never blocking an add.
const avatarQueue = {
  pending: [],
  busy: false,
  onSaved: () => {},
  push(channel) {
    if (this.pending.some((c) => String(c._id) === String(channel._id))) return;
    this.pending.push(channel);
    this.run();
  },
  async run() {
    if (this.busy || !this.pending.length) return;
    this.busy = true;
    const channel = this.pending.shift();
    const saved = await saveAvatar(channel).catch((err) => console.error("avatar failed", channel.name, err.message));
    if (saved) this.onSaved();
    this.busy = false;
    this.run();
  },
};

function wire(io) {
  const broadcast = profiles.broadcast || (async () => io.emit("library", await library()));

  io.on("connection", (socket) => {
    socket.on("library", async (ack) => ack(await library()));

    socket.on("video:add", async (data, ack) => {
      const res = await addVideo(data || {});
      ack(res);
      if (res.error) return;
      await broadcast();
      // one video, or a channel's Shorts
      (res.ids || [res.id]).forEach(enqueue);
      // reading the new video worked, so the connection is back for the waiting ones too
      wakeWaiting();
    });

    // "Retry now" on a failed video, or on one waiting for the connection
    socket.on("settings", async (ack) => ack(await getSettings()));

    // applies from the next download on; videos already downloaded stay as they are
    socket.on("settings:save", async (data, ack) => {
      const quality = Number(data?.quality);
      const rateLimit = Number(data?.rateLimit);
      const syncHours = Number(data?.syncHours);
      const deleteWatchedDays = Number(data?.deleteWatchedDays);
      const keepPerChannel = Number(data?.keepPerChannel);
      const known =
        QUALITIES.includes(quality) &&
        RATE_LIMITS.includes(rateLimit) &&
        SYNC_HOURS.includes(syncHours) &&
        DELETE_DAYS.includes(deleteWatchedDays) &&
        KEEP_COUNTS.includes(keepPerChannel);
      if (!known) return ack({ error: "Unknown setting." });
      const update = { quality, rateLimit, compatible: !!data.compatible, syncHours, deleteWatchedDays, keepPerChannel };
      await Settings.updateOne({ key: "app" }, update, { upsert: true });
      const settings = await getSettings();
      ack(settings);
      io.emit("settings", settings);
    });

    // disk use per channel and what the next cleanup would delete
    socket.on("storage", async (ack) => ack(await storage()));

    socket.on("storage:cleanup", async (ack) => {
      const res = await runCleanup(removeVideo);
      ack(res);
      if (res.removed) await broadcast();
    });

    socket.on("channel:follow", async ({ id, follow } = {}, ack) => {
      if (!validId(id)) return ack({ error: "This channel no longer exists." });
      const res = await followChannel(id, !!follow);
      ack(res);
      if (!res.error) await broadcast();
    });

    socket.on("channel:browse", async (data, ack) => ack(await browseChannel(data || {})));

    socket.on("channel:refresh", async (id, ack) => {
      const res = await refreshChannel(id);
      ack(res);
      if (res.error) return;
      await broadcast();
      // reading the channel worked, so YouTube is answering again
      wakeWaiting();
    });

    socket.on("channel:stop", async (id, ack) => {
      const res = await stopChannel(id);
      ack(res);
      await broadcast();
    });

    socket.on("channel:download", async (data, ack) => {
      const res = await addFromChannel(data || {});
      ack(res);
      if (res.error) return;
      await broadcast();
      res.ids.forEach(enqueue);
    });

    socket.on("video:retry", async (id, ack) => {
      if (!validId(id)) return ack();
      await Video.updateOne({ _id: id, status: { $in: ["failed", "waiting"] } }, { status: "queued", error: "", $unset: { retryAt: 1 } });
      ack();
      await broadcast();
      enqueue(id);
      // also ends a pause after YouTube's bot check
      resume();
    });

    socket.on("video:category", async ({ id, category }, ack) => {
      if (!validId(id)) return ack();
      const update = validId(category) ? { category } : { $unset: { category: 1 } };
      await Video.updateOne({ _id: id }, update);
      ack();
      await broadcast();
    });

    socket.on("video:watched", async (id, ack) => {
      if (!validId(id)) return ack();
      await Video.updateOne({ _id: id, status: "ready" }, { watchedAt: new Date() });
      ack();
      await broadcast();
    });

    // where playback was left; not broadcast, the player's own store already has it
    socket.on("video:position", async ({ id, position } = {}, ack) => {
      const seconds = Number(position);
      if (!validId(id) || !Number.isFinite(seconds) || seconds < 0) return ack?.();
      await Video.updateOne({ _id: id, status: "ready" }, { position: Math.round(seconds) });
      ack?.();
    });

    socket.on("video:remove", async (id, ack) => {
      if (!validId(id)) return ack();
      await removeVideo(id);
      ack();
      await broadcast();
    });

    socket.on("category:add", async (name, ack) => {
      if (!categoryName(name)) return ack({ error: "Give the category a name." });
      const category = await Category.create({ name: categoryName(name), order: await Category.countDocuments() });
      ack({ id: String(category._id) });
      await broadcast();
    });

    // the videos stay, they just leave the category
    socket.on("category:remove", async (id, ack) => {
      if (!validId(id)) return ack();
      await Promise.all([Category.deleteOne({ _id: id }), Video.updateMany({ category: id }, { $unset: { category: 1 } })]);
      ack();
      await broadcast();
    });
  });

  return broadcast;
}

await fs.mkdir(MEDIA_DIR, { recursive: true });
await mongoose.connect(MONGODB_URI);
await app.prepare();

const handle = app.getRequestHandler();
const server = createServer((req, res) => {
  if (req.url.startsWith("/media/")) return serveMedia(req, res);
  handle(req, res);
});
const io = new Server(server);
const profiles = startProfiles(io, { library, queueUploads, removeVideo });
const broadcast = wire(io);
const changed = () => broadcast().catch((err) => console.error("broadcast failed", err));
avatarQueue.onSaved = changed;
await startQueue(io, changed);
startSync({ queueUploads: profiles.queueUploads || queueUploads, enqueue, changed });
startCleanup(removeVideo, changed);
// channels saved before avatars existed, or whose avatar failed last time
(await Channel.find({ avatar: { $ne: true } }).lean()).forEach((c) => avatarQueue.push(c));

server.listen(PORT, "0.0.0.0", () => console.log(`hometube ready on :${PORT}`));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopRunning();
    process.exit(0);
  });
}
