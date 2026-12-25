import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  // 公开静态演示只包含本地数据适配器，业务接口与管理端均不进入演示包。
  resolve: {
    alias:
      mode === "demo"
        ? [
            {
              find: "./App.jsx",
              replacement: fileURLToPath(new URL("./src/demo/DemoApp.jsx", import.meta.url)),
            },
            {
              find: "../auth/AuthContext.jsx",
              replacement: fileURLToPath(new URL("./src/demo/client.js", import.meta.url)),
            },
            {
              find: "../api/client.js",
              replacement: fileURLToPath(new URL("./src/demo/client.js", import.meta.url)),
            },
          ]
        : [],
  },
  build: {
    outDir: "dist/client",
  },
  optimizeDeps: {
    include: ["react", "react-dom/client"],
  },
  server: {
    host: "0.0.0.0",
    allowedHosts: ["terminal.local"],
    proxy: {
      // 同源开发：前端 /api 转发到本地服务端，生产由反向代理承担。
      "/api": {
        target: "http://127.0.0.1:3001",
        changeOrigin: false,
      },
    },
    warmup: {
      clientFiles: ["./src/main.jsx"],
    },
  },
  plugins: [react()],
}));
