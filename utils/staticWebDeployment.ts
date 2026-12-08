// .netlify.app：Netlify 只会跑 netlify/functions/（目前只有 webdav 代理），api/ 目录里的
// Vercel serverless（语音合成/识别）它不认——直连 /api/fishaudio/tts 就是 404。静态名单
// 里的站点语音统一走主代理 worker（与 github.io 同一条已验证链路）。
const STATIC_HOST_SUFFIXES = ['.github.io', '.workers.dev', '.netlify.app'];
const STATIC_HOSTS = new Set(['github.io', 'friedsully.com', 'test.friedsully.com']);

export function isStaticWebDeployment(protocol: string, hostname: string): boolean {
  if (String(protocol || '').toLowerCase() === 'file:') return true;
  const host = String(hostname || '').trim().toLowerCase();
  return STATIC_HOSTS.has(host) || STATIC_HOST_SUFFIXES.some(suffix => host.endsWith(suffix));
}
