export const NOTE_AI_DOC_TYPES = ['lodging-tips', 'tips', 'emergency'] as const;
export type NoteAiDocType = (typeof NOTE_AI_DOC_TYPES)[number];

export function compact(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('zh-Hant')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function pretripTopic(section: string, title: string): string {
  const text = compact(`${section}${title}`);
  const topics: Array<[RegExp, string]> = [
    [/貨幣|匯率|現金|信用卡|atm/, 'currency'],
    [/插頭|插座|電壓|變壓器|轉接/, 'electricity'],
    [/簽證|護照|入境|海關/, 'entry'],
    [/通訊|網路|sim|esim|漫遊|wifi/, 'connectivity'],
    [/禮儀|禁忌|文化/, 'etiquette'],
    [/治安|詐騙|安全/, 'safety'],
    [/退稅|購物/, 'tax'],
    [/早餐/, 'breakfast'],
    [/超商|便利店/, 'convenience-store'],
    [/寄物|行李/, 'luggage'],
    [/停車/, 'parking'],
    [/退房|入住|飯店|住宿/, 'lodging'],
  ];
  return topics.find(([pattern]) => pattern.test(text))?.[1] ?? compact(`${section}:${title}`);
}

export function semanticKeyForPretrip(
  docType: Exclude<NoteAiDocType, 'emergency'>,
  section: string,
  title: string,
): string {
  return `${docType}:${pretripTopic(section, title)}`;
}

export function semanticKeyForEmergency(kind: string, name: string, phone = ''): string {
  if (kind === 'police' || kind === 'medical' || kind === 'embassy' || kind === 'insurance' || kind === 'hotel') {
    return `emergency:${kind}`;
  }
  return `emergency:${compact(name)}:${compact(phone)}`;
}

export function isNoteAiDocType(value: string): value is NoteAiDocType {
  return (NOTE_AI_DOC_TYPES as readonly string[]).includes(value);
}
