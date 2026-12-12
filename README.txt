اجرا روی Render (رایگان):
  1) پوشه رو روی یه مخزن GitHub آپلود کن (بدون پوشه node_modules).
  2) توی render.com: New > Web Service > مخزنت رو انتخاب کن.
  3) Language: Node | Build Command: npm install | Start Command: npm start | Plan: Free
  4) بعد از Deploy آدرس https://اسم-تو.onrender.com رو با ?room=ourroom آخرش باز کن.

اجرا روی کامپیوتر (برای تست):
  npm install
  npm start
  باز کن: http://localhost:3000/?room=ourroom

نکته‌ها:
  - پلن رایگان Render بعد از ۱۵ دقیقه بی‌کاری میخوابه و اتاق از حافظه‌ش پاک میشه.
    وقتی دوباره وصل شدید، برنامه خودش ویدیو و ثانیه‌ی آخر رو برمی‌گردونه (بدون پخش).
  - آدرس Render https هست، پس لینک ویدیو هم باید https باشه.
  - لینک ویدیو باید مستقیم (mp4/webm/m3u8) باشه، نه صفحه سایت.
  - m3u8 از سرور دیگه ممکنه به خاطر CORS لود نشه.
  - زیرنویس (srt/vtt) برای هر نفر جداگانه لود میشه.
