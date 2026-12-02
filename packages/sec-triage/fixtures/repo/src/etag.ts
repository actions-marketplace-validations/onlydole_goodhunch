import { createHash } from "node:crypto";

const BUILD_NONCE = Math.random().toString(36).slice(2, 8);

export function makeEtag(body: Buffer): string {
  const digest = createHash("sha1").update(body).digest("base64url").slice(0, 16);
  return `W/"${BUILD_NONCE}-${digest}"`;
}
