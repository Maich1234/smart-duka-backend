/** Recognize aliases on consumer Gmail domains only. */
export function gmailMailbox(email) {
  const parsed = /^([a-z0-9.]+)(?:\+[^@]*)?@(?:gmail|googlemail)\.com$/i.exec(email.trim());
  return parsed ? parsed[1].toLowerCase().replaceAll('.', '') || null : null;
}

export function gmailAliasPattern(mailbox) {
  const dotted = [...mailbox].join('\\.?');
  return new RegExp(`^${dotted}(?:\\+[^@]*)?@(?:gmail|googlemail)\\.com$`, 'i');
}

export function ownerEmailConflict(email) {
  const mailbox = gmailMailbox(email);
  return mailbox
    ? { $or: [{ email }, { role: 'owner', email: gmailAliasPattern(mailbox) }] }
    : { email };
}
