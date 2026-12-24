import type { NextConfig } from 'next';

const isDev = process.env.NODE_ENV !== 'production';

// 사이트의 모든 자원(스크립트·폰트·이미지)은 utcloud.io 자체에서 제공된다.
// 예외: Cloudflare Web Analytics — 프록시가 beacon 스크립트를 자동 삽입하고
//       cloudflareinsights.com 으로 통계를 전송한다.
// 'unsafe-inline'(script): Next.js가 페이지 데이터를 인라인 스크립트로 넣기 때문에 필요.
// 'unsafe-eval' / ws: 는 개발 서버(핫 리로드)에서만 허용.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self' https://cloudflareinsights.com${isDev ? ' ws:' : ''}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(isDev ? [] : ['upgrade-insecure-requests']),
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
];

const nextConfig: NextConfig = {
  output: 'standalone',
  poweredByHeader: false, // X-Powered-By: Next.js 숨김
  eslint: {
    ignoreDuringBuilds: true,
  },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
