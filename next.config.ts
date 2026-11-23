import type { NextConfig } from 'next';
const nextConfig: NextConfig = {
  // Prevent Next dev from generating a watched AGENTS.md file on each start.
  agentRules: false,
  poweredByHeader: false,
  experimental: {
    agentUpgrade: 'security',
  },
  images: {
    remotePatterns: [{ protocol: 'https', hostname: 'images.unsplash.com' }],
  },
};
export default nextConfig;
