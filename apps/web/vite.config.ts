import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
const path=(s:string)=>fileURLToPath(new URL(s,import.meta.url));
export default defineConfig({root:path('./'),plugins:[react()],server:{host:'127.0.0.1'},build:{outDir:path('../../dist/web'),emptyOutDir:true,sourcemap:false}});
