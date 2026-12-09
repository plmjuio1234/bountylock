import type { NextConfig } from "next";

const standardPageExtensions = ["tsx", "ts", "jsx", "js"];
const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  typescript: {
    tsconfigPath: process.env.BOUNTYLOCK_UI_TSCONFIG ?? "tsconfig.json",
  },
  pageExtensions:
    process.env.NODE_ENV === "development"
      ? ["dev.tsx", ...standardPageExtensions]
      : standardPageExtensions,
};

export default nextConfig;
