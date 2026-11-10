import { getTelegramConfig, sendTelegramMessage } from '../src/lib/telegram';

async function main() {
  const config = getTelegramConfig();
  if (!config) {
    console.error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in .env');
    process.exitCode = 1;
    return;
  }
  await sendTelegramMessage({
    text: [
      '<b>DealRadar Telegram test</b>',
      'Manual SuperCoins stock alerts are configured.',
      `Chat: <code>${config.chatId}</code>`,
    ].join('\n'),
    parseMode: 'HTML',
  });
  console.log(JSON.stringify({ event: 'telegram_test_ok', chatId: config.chatId }));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
