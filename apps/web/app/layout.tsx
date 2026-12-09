import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Providers } from "./providers";
import "./fonts/pretendard.css";
import "./globals.css";
import "../styles/primitives.css";
import "./v5.css";
import "./v5-app.css";

export const metadata: Metadata = {
  title: "BountyLock | 보안 제보 워크스페이스",
  description: "프로젝트 보안 제보와 에스크로 검토 워크스페이스",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="ko">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
