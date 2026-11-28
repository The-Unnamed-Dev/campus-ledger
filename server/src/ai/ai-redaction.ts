
const MASK = '[已遮盖]';
export const AI_API_KEY_MIN_LENGTH = 23;
const API_KEY = new RegExp(String.raw`\bsk-[A-Za-z0-9_-]{${AI_API_KEY_MIN_LENGTH - 3},}`);
const API_KEY_REDACTION = new RegExp(API_KEY.source, 'g');
const CONTACT_LABEL = '(?:付款|支付)(?:人|方)?(?:手机号(?:码)?|电话|邮箱)|(?:登录|登陆|联系)?(?:电子邮箱|邮箱|手机号(?:码)?|电话)';
const LABEL = `${CONTACT_LABEL}|(?:付款|支付)(?:人|方)(?:姓名|名称|[账帐][号户])?|(?:付款|支付)(?:[账帐][号户]|卡号)|交易(?:单号|编号|号)|商户(?:单号|订单号)|(?:用户|登录|登陆)(?:[账帐][号户]|标识|ID)|[账帐][号户](?:标识)?|银行卡号|(?:登录|登陆|访问|授权)?(?:令牌|密码)|API[ _-]?(?:KEY|密钥)`;
const HORIZONTAL_SPACE = String.raw`[\t\p{Zs}]`;
const SEPARATOR = String.raw`${HORIZONTAL_SPACE}*[：:=]${HORIZONTAL_SPACE}*(?:(?:\r\n?|\n)${HORIZONTAL_SPACE}*)?`;
const AUTHORIZATION_BEARER = new RegExp(
  String.raw`(\bAuthorization["']?${SEPARATOR}["']?Bearer${HORIZONTAL_SPACE}+)[A-Za-z0-9._~+/-]+=*`,
  'giu',
);
const QUOTED = String.raw`“[^”\r\n]+”|「[^」\r\n]+」|【[^】\r\n]+】|\[[^\]\r\n]+\]|（[^）\r\n]+）|\([^)\r\n]+\)|"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'`;
const BOUNDARY = String.raw`\r\n，,；;。！？!?、【】\[\]（）()`;
const EMAIL = String.raw`[A-Z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+`;
const PHONE = String.raw`(?:(?:\+86|0086)[ \t-]?)?1[3-9]\d(?:[ \t-]?\d{4}){2}|\+[1-9]\d{7,14}`;
const FORMATTED_CONTACT = String.raw`(?:${EMAIL}|${PHONE})(?![A-Z0-9-])`;
const LABELED = new RegExp(
  String.raw`((?:${CONTACT_LABEL})${SEPARATOR})${FORMATTED_CONTACT}|` +
  String.raw`((?:${LABEL})${SEPARATOR})(?:${QUOTED}|[^${BOUNDARY}]+?(?=${HORIZONTAL_SPACE}+(?:${LABEL})${HORIZONTAL_SPACE}*[：:=]|[${BOUNDARY}]|$))`,
  'giu',
);
const UNLABELED_CONTACT = new RegExp(String.raw`(?<![A-Z0-9_])${FORMATTED_CONTACT}`, 'giu');
const LONG_IDENTIFIER = /(?<!\p{Nd})\p{Nd}{16,}(?!\p{Nd})/gu;

export function containsAiApiKey(value: string): boolean {
  return API_KEY.test(value);
}

export function redactLedgerText(value: string | null, knownIds: readonly string[] = []): string | null {
  if (value === null) return null;
  // Mask whole labeled values before inserting markers that could split a quoted or labeled field.
  let text = value
    .replace(LABELED, (_match, contact: string | undefined, label: string) => (contact ?? label) + MASK)
    .replace(AUTHORIZATION_BEARER, `$1${MASK}`);
  for (const id of knownIds) text = text.replaceAll(id, MASK);
  return text
    .replace(API_KEY_REDACTION, MASK)
    .replace(UNLABELED_CONTACT, MASK)
    .replace(LONG_IDENTIFIER, MASK);
}
