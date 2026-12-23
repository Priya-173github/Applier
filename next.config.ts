import type { NextConfig } from "next";
const config: NextConfig = {
  serverExternalPackages: ["playwright"],
  experimental: { serverActions: { bodySizeLimit: "10mb" } },
};
export default config;
