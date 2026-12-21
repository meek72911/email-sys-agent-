import type { NextConfig } from 'next';
const nextConfig: NextConfig = {
  ...(process.env.RELAY_LOCAL_DEMO === 'true' && { devIndicators: false }),
  experimental: { serverActions: { bodySizeLimit: '3mb' } } };
export default nextConfig;
