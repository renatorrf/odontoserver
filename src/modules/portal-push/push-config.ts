import { createECDH } from 'node:crypto';

export interface VapidDetails { publicKey: string; privateKey: string; subject: string }

export function readVapidConfig(env: NodeJS.ProcessEnv): VapidDetails | null {
  const canonicalKeys = env.VAPID_PUBLIC_KEY?.trim() || env.VAPID_PRIVATE_KEY?.trim();
  const publicKey = (canonicalKeys ? env.VAPID_PUBLIC_KEY : env.PUSH_VAPID_PUBLIC_KEY)?.trim();
  const privateKey = (canonicalKeys ? env.VAPID_PRIVATE_KEY : env.PUSH_VAPID_PRIVATE_KEY)?.trim();
  const subject = (canonicalKeys ? env.VAPID_SUBJECT : env.PUSH_VAPID_SUBJECT)?.trim();
  if (!publicKey || !privateKey || !subject || ![publicKey, privateKey].every((key) => /^[\w-]+$/.test(key))) return null;
  try {
    const contact = new URL(subject);
    if (!(contact.protocol === 'mailto:' && /^[^@\s]+@[^@\s]+$/.test(contact.pathname))
      && !(contact.protocol === 'https:' && contact.hostname !== 'localhost')) return null;
    const key = createECDH('prime256v1');
    const privateBytes = Buffer.from(privateKey, 'base64url');
    if (privateBytes.length !== 32) return null;
    key.setPrivateKey(privateBytes);
    if (key.getPublicKey().toString('base64url') !== publicKey) return null;
    return { publicKey, privateKey, subject };
  } catch {
    return null;
  }
}

export function isPushEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
      && url.pathname.length > 1 && (url.hostname === 'fcm.googleapis.com'
        || url.hostname === 'updates.push.services.mozilla.com'
        || url.hostname.endsWith('.push.apple.com')
        || url.hostname.endsWith('.notify.windows.com'));
  } catch {
    return false;
  }
}
