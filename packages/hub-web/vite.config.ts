import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      '@': path.resolve(__dirname, './src'),
      react: path.resolve(__dirname, './node_modules/react'),
      'react-dom': path.resolve(__dirname, './node_modules/react-dom'),
    },
  },
  build: {
    chunkSizeWarningLimit: 850,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules\/(react|react-dom|scheduler)\//,
              priority: 40,
            },
            {
              name: 'vendor-radix',
              test: /node_modules\/(radix-ui|@radix-ui)\//,
              priority: 30,
            },
            {
              name: 'vendor-markdown',
              test: /node_modules\/(react-markdown|remark-|unified|micromark|mdast|hast|unist|vfile|remend|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities)/,
              priority: 25,
            },
            {
              name: 'vendor-table',
              test: /node_modules\/@tanstack\//,
              priority: 25,
            },
            {
              name: 'vendor-icons',
              test: /node_modules\/lucide-react\//,
              priority: 20,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:9900',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:9900',
        ws: true,
        changeOrigin: true,
      },
    },
  },
})
