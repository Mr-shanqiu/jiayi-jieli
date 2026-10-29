import { createApp } from "./http/app.ts";
import { getConfig } from "./config.ts";

const config = getConfig();
const app = createApp();

app.listen(config.PORT, () => {
  console.log(`嫁衣接力 API 已启动：http://localhost:${config.PORT}（${config.APP_ENV}）`);
});
