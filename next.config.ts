import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* ... your other configuration options ... */

  allowedDevOrigins: [
    "localhost",
    "127.0.0.1",
    "localhost:5173",
    "127.0.0.1:5173",
    "null"
  ]
};

export default nextConfig;