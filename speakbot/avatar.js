import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { getClientInfo, getUidFromPublicKey } from "@honeybbq/teamspeak-client";

export async function syncAvatar(client, identity, serverHost, avatarPath) {
  const image = readFileSync(avatarPath);
  const hash = createHash("md5").update(image).digest("hex");
  const current = await getClientInfo(client, client.clientID());

  if (current.client_flag_avatar?.toLowerCase() === hash) {
    return { changed: false, hash };
  }

  const remotePath = `/${avatarFileName(identity)}`;
  const transfer = await client.fileTransferInitUpload(
    0n,
    remotePath,
    "",
    BigInt(image.byteLength),
    true,
  );
  await client.uploadFileData(serverHost, transfer, Readable.from(image));
  await client.execCommand(`clientupdate client_flag_avatar=${hash}`);

  const updated = await getClientInfo(client, client.clientID());
  if (updated.client_flag_avatar?.toLowerCase() !== hash) {
    throw new Error("服务器未确认朗读助手的新头像标识");
  }

  return { changed: true, hash };
}

export function avatarFileName(identity) {
  const uid = getUidFromPublicKey(identity.publicKeyBase64());
  const uidBytes = Buffer.from(uid, "base64");
  if (uidBytes.length !== 20) {
    throw new Error("TeamSpeak身份UID长度无效");
  }

  const encoded = uidBytes
    .toString("hex")
    .replace(/[0-9a-f]/gu, (char) =>
      String.fromCharCode("a".charCodeAt(0) + Number.parseInt(char, 16)),
    );
  return `avatar_${encoded}`;
}
