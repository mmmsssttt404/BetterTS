const SPEECH_SKIP_TARGETS = new Set(["speak", "speech", "tts", "朗读", "语音"]);

export function parseSpeechCommand(raw, nickname) {
  const text = raw.trim();
  const mentionedText = parseMention(text, nickname);
  if (mentionedText !== null) {
    return parseMentionedSpeech(mentionedText);
  }

  if (!text.startsWith("!") && !text.startsWith("！")) {
    return null;
  }

  const body = text.slice(1).trim();
  const switchMatch = /^switch(?:\s+(\S+))?$/iu.exec(body);
  if (switchMatch) {
    return {
      action: "switch",
      model: switchMatch[1]?.toLocaleLowerCase() ?? null,
    };
  }

  const skipMatch = /^skip(?:\s+(\S+))?$/iu.exec(body);
  if (!skipMatch) {
    return null;
  }

  const target = skipMatch[1]?.toLowerCase() ?? "";
  if (target && !SPEECH_SKIP_TARGETS.has(target)) {
    return null;
  }
  return { action: "skip", targeted: target !== "" };
}

export function parseSpeakCommand(raw, nickname) {
  const command = parseSpeechCommand(raw, nickname);
  return command?.action === "speak" ? command.text : null;
}

function parseMention(text, nickname) {
  if (typeof nickname !== "string" || nickname.trim() === "") {
    return null;
  }

  const ts6Match = /^<@\d+\|([^>]+)>\s*([\s\S]*)$/u.exec(text);
  if (ts6Match) {
    const label = ts6Match[1].trim().replace(/^[@＠]/u, "").trim();
    return sameNickname(label, nickname)
      ? normalizeText(ts6Match[2])
      : null;
  }

  const richMatch = /^(?:[@＠])?\[url=client:\/\/[^\]]+\]([\s\S]*?)\[\/url\](?:\s+([\s\S]*))?$/iu.exec(text);
  if (richMatch) {
    const label = richMatch[1].trim().replace(/^[@＠]/u, "").trim();
    return sameNickname(label, nickname)
      ? normalizeText(richMatch[2] ?? "")
      : null;
  }

  const plainMatch = /^[@＠](\S+)(?:\s+([\s\S]*))?$/u.exec(text);
  if (!plainMatch) {
    return null;
  }
  return sameNickname(plainMatch[1], nickname)
    ? normalizeText(plainMatch[2] ?? "")
    : null;
}

function normalizeText(text) {
  return text
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function parseMentionedSpeech(text) {
  const reverseMatch = /^(?:倒放朗读|倒放)(?:(?:\s*[:：]\s*)|\s+|$)([\s\S]*)$/u.exec(text);
  if (!reverseMatch) {
    return { action: "speak", text };
  }
  return {
    action: "speak",
    text: normalizeText(reverseMatch[1] ?? ""),
    reverse: true,
  };
}

function sameNickname(actual, expected) {
  return actual.trim().toLocaleLowerCase() === expected.trim().toLocaleLowerCase();
}
