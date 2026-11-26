
const MASK = '[已遮盖]';
const LABEL = '付款人(?:姓名|名称|账号|账户)?|支付人(?:姓名|名称|账号|账户)?|付款(?:账户|账号|卡号)|支付(?:账户|账号|卡号)|交易(?:单号|编号|号)|商户单号|用户(?:账号|标识|ID)|账号(?:标识)?|账户(?:标识)?|银行卡号';
const QUOTED = String.raw`“[^”\r\n]+”|「[^」\r\n]+」|【[^】\r\n]+】|\[[^\]\r\n]+\]|（[^）\r\n]+）|\([^)\r\n]+\)|"[^"\r\n]+"|'[^'\r\n]+'`;
const BOUNDARY = String.raw`\r\n，,；;。！？!?、【】\[\]（）()`;
const LABELED = new RegExp(
  '(' + '(?:' + LABEL + ')' + '[\\t ]*[：:=][\\t ]*' + ')' +
  '(?:' + QUOTED + '|[^' + BOUNDARY + ']+?(?=[\\t ]+(?:' + LABEL + ')[\\t ]*[：:=]|[' + BOUNDARY + ']|$))',
  'giu',
);
const LONG_IDENTIFIER = /(?<!\p{Nd})\p{Nd}{16,}(?!\p{Nd})/gu;

export function redactLedgerText(value: string | null, knownIds: readonly string[] = []): string | null {
  if (value === null) return null;
  let text = value;
  for (const id of knownIds) text = text.replaceAll(id, MASK);
  return text
    .replace(LABELED, (_match, label: string) => label + MASK)
    .replace(LONG_IDENTIFIER, MASK);
}
