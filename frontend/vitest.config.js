import{defineConfig}from"vitest/config";import react from"@vitejs/plugin-react";
export default defineConfig({plugins:[react()],test:{environment:"jsdom",setupFiles:["./tests/setup.js"],include:["tests/**/*.test.jsx"],testTimeout:30000,hookTimeout:30000,fileParallelism:false}});
