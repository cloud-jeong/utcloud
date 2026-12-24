import { NextRequest, NextResponse } from 'next/server';
import nodemailer from 'nodemailer';

// ── 제한값 ────────────────────────────────────────────────
const MAX_BODY_BYTES = 10 * 1024; // 요청 본문 최대 10KB
const LIMITS = { name: 50, email: 254, company: 100, message: 5000 } as const;
const IP_WINDOW_MS = 10 * 60 * 1000; // 10분
const IP_MAX_REQUESTS = 5; // IP당 10분에 5회
const DAILY_MAX_SENDS = 30; // 사이트 전체 하루 30통
const MIN_FILL_MS = 3000; // 3초보다 빨리 제출하면 봇으로 판단

const ALLOWED_ORIGINS = new Set([
  'https://utcloud.io',
  'https://www.utcloud.io',
  ...(process.env.NODE_ENV !== 'production' ? ['http://localhost:3000', 'http://127.0.0.1:3000'] : []),
]);

// ── 메모리 기반 횟수 기록 (컨테이너 1대 기준, 재시작 시 초기화) ──
const ipHits = new Map<string, number[]>();
const daily = { day: '', count: 0 };

function todayKST() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function hitIp(ip: string): boolean {
  const now = Date.now();

  // 오래된 기록 정리 (메모리 무한 증가 방지)
  if (ipHits.size > 5000) {
    for (const [key, times] of ipHits) {
      if (times.every((t) => now - t > IP_WINDOW_MS)) ipHits.delete(key);
    }
    if (ipHits.size > 5000) ipHits.clear();
  }

  const recent = (ipHits.get(ip) ?? []).filter((t) => now - t < IP_WINDOW_MS);
  if (recent.length >= IP_MAX_REQUESTS) {
    ipHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  ipHits.set(ip, recent);
  return true;
}

function dailyRemaining(): boolean {
  const day = todayKST();
  if (daily.day !== day) {
    daily.day = day;
    daily.count = 0;
  }
  return daily.count < DAILY_MAX_SENDS;
}

// ── 유틸 ────────────────────────────────────────────────
function getClientIp(req: NextRequest): string {
  return (
    req.headers.get('cf-connecting-ip') ??
    req.headers.get('x-forwarded-for')?.split(',')[0].trim() ??
    'unknown'
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 한 줄 입력값: 줄바꿈·제어문자 제거 (메일 헤더 인젝션 방지)
function singleLine(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

// 여러 줄 입력값: 줄바꿈/탭만 허용
function multiLine(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
}

async function readBodyLimited(req: NextRequest): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) return null;
  if (!req.body) return '';

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

// ── 핸들러 ──────────────────────────────────────────────
export async function POST(req: NextRequest) {
  // 1. 출처 확인 (다른 사이트에서 직접 호출 차단)
  const origin = req.headers.get('origin');
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    return fail('허용되지 않은 요청입니다.', 403);
  }

  // 2. JSON 요청만 허용
  if (!req.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return fail('잘못된 요청 형식입니다.', 415);
  }

  // 3. IP당 횟수 제한
  if (!hitIp(getClientIp(req))) {
    return fail('요청이 너무 많습니다. 10분 후 다시 시도해 주세요.', 429);
  }

  // 4. 본문 크기 제한
  const raw = await readBodyLimited(req);
  if (raw === null) {
    return fail('요청 크기가 너무 큽니다.', 413);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    body = parsed;
  } catch {
    return fail('잘못된 요청 형식입니다.', 400);
  }

  // 5. 타입 검증
  const { name, email, company = '', message, website = '', startedAt } = body;
  if (
    typeof name !== 'string' ||
    typeof email !== 'string' ||
    typeof company !== 'string' ||
    typeof message !== 'string' ||
    typeof website !== 'string'
  ) {
    return fail('잘못된 요청 형식입니다.', 400);
  }

  // 6. 봇 차단: 숨김 필드가 채워졌거나 너무 빨리 제출 → 성공한 척하고 메일은 보내지 않음
  const elapsed = typeof startedAt === 'number' ? Date.now() - startedAt : 0;
  if (website !== '' || elapsed < MIN_FILL_MS) {
    return NextResponse.json({ ok: true });
  }

  // 7. 값 정리 + 필수/길이 검증
  const clean = {
    name: singleLine(name),
    email: singleLine(email),
    company: singleLine(company),
    message: multiLine(message),
  };

  if (!clean.name || !clean.email || !clean.message) {
    return fail('필수 항목을 입력해 주세요.', 400);
  }
  if (
    clean.name.length > LIMITS.name ||
    clean.email.length > LIMITS.email ||
    clean.company.length > LIMITS.company ||
    clean.message.length > LIMITS.message
  ) {
    return fail('입력 가능한 글자 수를 초과했습니다.', 400);
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(clean.email)) {
    return fail('올바른 이메일을 입력해 주세요.', 400);
  }

  // 8. 하루 전체 발송 한도 (Gmail 계정 보호)
  if (!dailyRemaining()) {
    return fail('오늘 접수 가능한 문의가 마감되었습니다. 이메일로 직접 문의해 주세요.', 429);
  }

  const safe = {
    name: escapeHtml(clean.name),
    email: escapeHtml(clean.email),
    company: escapeHtml(clean.company || '(미입력)'),
    message: escapeHtml(clean.message),
  };

  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT ?? 587),
      secure: false,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    await transporter.sendMail({
      from: `"UTCloud 홈페이지" <${process.env.SMTP_USER}>`,
      to: process.env.CONTACT_EMAIL_TO,
      replyTo: clean.email,
      subject: `[UTCloud 문의] ${clean.name}님의 상담 신청`,
      text: [
        `이름: ${clean.name}`,
        `이메일: ${clean.email}`,
        `회사명: ${clean.company || '(미입력)'}`,
        '',
        `문의 내용:`,
        clean.message,
      ].join('\n'),
      html: `
        <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #2d82f5; margin-bottom: 24px;">UTCloud 문의 접수</h2>
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 8px 0; color: #6b7280; width: 80px;">이름</td>
              <td style="padding: 8px 0; font-weight: 600;">${safe.name}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #6b7280;">이메일</td>
              <td style="padding: 8px 0;">${safe.email}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #6b7280;">회사명</td>
              <td style="padding: 8px 0;">${safe.company}</td>
            </tr>
          </table>
          <hr style="margin: 16px 0; border-color: #e5e7eb;" />
          <p style="color: #6b7280; font-size: 14px; margin-bottom: 8px;">문의 내용</p>
          <p style="white-space: pre-wrap; line-height: 1.6;">${safe.message}</p>
        </div>
      `,
    });

    daily.count += 1;
    return NextResponse.json({ ok: true });
  } catch (err) {
    // 개인정보가 섞일 수 있는 에러 메시지 대신 코드만 기록
    const e = err as { code?: string; responseCode?: number };
    console.error('[contact] email send error:', e.code ?? 'UNKNOWN', e.responseCode ?? '');
    return fail('이메일 발송에 실패했습니다.', 500);
  }
}
