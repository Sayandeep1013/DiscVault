import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["pg"],
  // The new drive (/drive) comes from workspace packages that ship TypeScript source.
  transpilePackages: ["@discvault/ui", "@discvault/drive", "@discvault/screens"],
  async headers() {
    return [
      {
        // An invite link's code is a secret (D9): pages under /join never send
        // their address on to another site as the Referer.
        source: "/join/:path*",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
    ];
  },
};

export default nextConfig;
