# LINE ↔ Discord 雙向同步 Bot（Node.js）

功能：讓指定的 Discord 頻道與 LINE 群組雙向同步訊息（含防回聲、綁定、基本附件處理）。

## 快速開始
1. 將 `.env.example` 複製為 `.env` 並填入 token、綁定等。
2. `npm install`
3. 本機測試：`npm run dev`
4. 部署到可公開的 HTTPS（Railway/Render）。
5. 在 LINE Developers 啟用 Webhook：`https://你的網域/webhook/line`。

## 重要環境變數
- `DISCORD_BOT_TOKEN`：Discord 機器人 token（需開啟 Message Content Intent）。
- `LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN`：LINE Messaging API 的憑證。
- `BINDINGS`：`DiscordChannelID|LineGroupID` 多組以 `;` 分隔。
- `ADMINS`：可使用 /bind /unbind 的 Discord 使用者 ID。

## 指令
- `/bind <LINE_GROUP_ID>`：把當前 Discord 頻道綁到某個 LINE 群。
- `/unbind`：解除當前頻道的綁定。
