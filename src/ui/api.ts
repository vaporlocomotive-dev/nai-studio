let csrfPromise: Promise<string> | undefined;

async function csrf(): Promise<string> {
  if (!csrfPromise) csrfPromise = fetch('/api/session', { credentials: 'same-origin' })
    .then(async response => {
      if (!response.ok) throw new Error('스튜디오 연결을 확인한 뒤 다시 시도해 주세요.');
      const data = await response.json() as { csrfToken: string };
      return data.csrfToken;
    }).catch(error => { csrfPromise = undefined; throw error; });
  return csrfPromise;
}

async function fetchWithCsrf(path: string, buildInit: (token?: string) => RequestInit, needCsrf: boolean): Promise<Response> {
  let token = needCsrf ? await csrf() : undefined;
  let response = await fetch(path, buildInit(token));
  if (needCsrf && response.status === 403 && response.headers.get('x-studio-csrf-error') === '1') {
    csrfPromise = undefined;
    token = await csrf();
    response = await fetch(path, buildInit(token));
  }
  return response;
}

export async function api<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const needCsrf = method !== 'GET' && method !== 'HEAD';
  const response = await fetchWithCsrf(path, token => {
    const headers: Record<string, string> = {};
    if (token) headers['x-studio-csrf'] = token;
    if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
    return {
      method, headers, credentials: 'same-origin',
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    };
  }, needCsrf);
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `요청을 완료하지 못했어요. (${response.status})`);
  return data as T;
}

export async function apiDownload(path: string, body: unknown, fallbackFilename: string): Promise<{ size: number; filename: string }> {
  const response = await fetchWithCsrf(path, token => ({
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'x-studio-csrf': token } : {}) },
    body: JSON.stringify(body),
  }), true);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || `백업을 다운로드하지 못했어요. (${response.status})`);
  }
  const cd = response.headers.get('content-disposition') ?? '';
  const match = /filename\*=UTF-8''([^;]+)|filename="([^"]+)"/i.exec(cd);
  let filename = fallbackFilename;
  if (match) {
    const rawName = match[1] ?? match[2] ?? fallbackFilename;
    try { filename = decodeURIComponent(rawName); } catch { filename = rawName; }
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { size: blob.size, filename };
}

export async function apiUploadRaw<T = unknown>(path: string, file: Blob, extraHeaders: Record<string, string> = {}): Promise<T> {
  const response = await fetchWithCsrf(path, token => ({
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/zip',
      ...extraHeaders,
      ...(token ? { 'x-studio-csrf': token } : {}),
    },
    body: file,
  }), true);
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `복원을 완료하지 못했어요. (${response.status})`);
  return data as T;
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
export const bytes = (size: number) => size < 1024 * 1024 ? `${(size / 1024).toFixed(0)} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`;
export const dateTime = (date: string) => new Date(date).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
