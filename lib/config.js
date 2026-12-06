function need(name) {
  const value = process.env[name];
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

export const MONGODB_URI = need("MONGODB_URI");
export const PORT = Number(need("PORT"));
export const MEDIA_DIR = need("MEDIA_DIR");
// optional: everyone at home gets their own library (lib/profiles.js); locks the cleanup rules too
export const PROFILES = /^(1|true|yes)$/i.test(process.env.HOMETUBE_PROFILES || "");
