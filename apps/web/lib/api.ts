export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

type ApiRequestOptions = RequestInit & {
  csrfToken?: string;
};

export async function apiRequest<T>(
  path: string,
  { csrfToken, ...init }: ApiRequestOptions = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (csrfToken) headers.set("X-CSRF-Token", csrfToken);
  const response = await fetch(path, {
    ...init,
    cache: "no-store",
    credentials: "same-origin",
    headers,
  });

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : `요청을 처리하지 못했습니다 (${response.status}).`;
    throw new ApiRequestError(message, response.status);
  }
  if (!body || typeof body !== "object") {
    throw new ApiRequestError("서버 응답 형식이 올바르지 않습니다.", response.status);
  }
  return body as T;
}

export function readCsrfCookie() {
  if (typeof document === "undefined") return null;
  const entry = document.cookie.split(";").map((item) => item.trim()).find((item) => item.startsWith("bl_csrf="));
  if (!entry) return null;
  try {
    return decodeURIComponent(entry.slice("bl_csrf=".length)) || null;
  } catch {
    return null;
  }
}
