const LOOPBACK = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/;

/**
 * The origin of a Reviewsmith server as a person gives it, without path, query and user name; null when it is
 * neither `https` nor `http` on this computer, as our tokens go there.
 */
export function originOf(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const allowed = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.test(url.hostname));
  return allowed ? url.origin : null;
}
