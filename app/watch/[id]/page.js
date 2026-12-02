"use client";

import { useParams } from "next/navigation";
import Link from "next/link";

// Components
import AppShell from "@/components/AppShell";
import ChannelAvatar from "@/components/ChannelAvatar";
import GrownUp from "@/components/GrownUp";
import Icon from "@/components/Icon";

// Partials
import DeleteButton from "./partials/DeleteButton";
import Description from "./partials/Description";
import Player from "./partials/Player";
import UpNext from "./partials/UpNext";

// Hooks
import { useKids } from "@/hooks/useKids";

// Store
import useLibraryStore from "@/store/useLibraryStore";

// Utils
import { fmtClock } from "@/utils/shortcuts";
import { getSocket } from "@/utils/socket";

// Styles
import Styles from "./styles.module.scss";

// What the player area says until the file is there; kids: a kids profile can't delete it.
const notReadyText = (video, kids) => {
  if (video.membersOnly && kids) return "This video is only for the channel's members on YouTube, so it can't be downloaded.";
  if (video.membersOnly) return "This video is only for the channel's members on YouTube, so it can't be downloaded. You can delete it.";
  if (video.status === "failed") return `This video couldn't be downloaded: ${video.error}`;
  if (video.status === "waiting" && video.slowedDown) {
    return `YouTube asked HomeTube to slow down, so downloads are paused for a while. They resume on their own at ${fmtClock(video.retryAt)}.`;
  }
  if (video.status === "waiting") return "Waiting for the connection to come back.";
  if (video.status === "queued") return "This video is waiting its turn to download.";
  return "This video is still downloading.";
};

const Watch = () => {
  const { id } = useParams();
  const { videos, channels, categories, loaded } = useLibraryStore();
  const video = videos.find((v) => v.id === id);
  const kids = useKids() === "locked";

  if (!video) {
    return (
      <AppShell>
        {loaded && (
          <div className={Styles.missing}>
            <h2>This video isn't in your library.</h2>
            <Link href="/" className="btn">
              Back to home
            </Link>
          </div>
        )}
      </AppShell>
    );
  }

  const channel = channels.find((c) => c.id === video.channel);
  const channelName = channel?.name || "Unknown channel";

  const setCategory = (e) => getSocket().emit("video:category", { id, category: e.target.value }, () => {});

  return (
    <AppShell theater>
      <title>{`${video.title} · HomeTube`}</title>
      <div className={Styles.theater}>
        {video.status === "ready" ? (
          <Player key={id} video={video} />
        ) : (
          <p className={Styles.notReady}>{notReadyText(video, kids)}</p>
        )}
      </div>

      <div className={Styles.layout}>
        <div className={Styles.primary}>
          <h1 className={Styles.title}>{video.title}</h1>

          <div className={Styles.meta}>
            <Link href={`/channel/${video.channel}`} className={Styles.channel}>
              <ChannelAvatar channel={channel} size={40} />
              <span className={Styles.channelText}>
                <b>{channelName}</b>
                {videos.filter((v) => v.channel === video.channel).length} saved
              </span>
            </Link>

            {!kids && (
              <div className={Styles.actions}>
                <GrownUp name="category">
                  <label className={`btn ${Styles.category}`}>
                    <Icon name="tag" size={20} />
                    <select value={video.category} onChange={setCategory} aria-label="Category">
                      <option value="">No category</option>
                      {categories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </GrownUp>
                <GrownUp name="youtube">
                  <a href={video.url} target="_blank" rel="noreferrer" className="btn">
                    <Icon name="external" size={20} /> YouTube
                  </a>
                </GrownUp>
                <GrownUp name="delete">
                  <DeleteButton id={id} />
                </GrownUp>
              </div>
            )}
          </div>

          <Description video={video} />
        </div>

        <UpNext key={id} video={video} />
      </div>
    </AppShell>
  );
};

export default Watch;
