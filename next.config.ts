import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  allowedDevOrigins: ['172.16.3.9'],
  output: 'standalone',
  // Runtime secrets and user media are supplied by the deployment.
  outputFileTracingExcludes: {
    '/*': ['./.env', './.env.*', './data/**/*'],
  },
}

export default nextConfig
