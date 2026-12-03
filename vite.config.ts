export interface ViteUserConfig {
  base?: string;
  publicDir?: string;
  server?: {
    host?: boolean | string;
    port?: number;
  };
  build?: {
    outDir?: string;
    assetsDir?: string;
    target?: string;
    sourcemap?: boolean;
  };
}

function defineConfig(config: ViteUserConfig): ViteUserConfig {
  return config;
}

export default defineConfig({
  base: './',
  publicDir: 'public',
  server: {
    host: true,
    port: 5173,
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    target: 'es2022',
    sourcemap: false,
  },
});
