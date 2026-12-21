# ---------- build: คอมไพล์ server (tsc) และ build หน้าเว็บ (vite) ----------
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
# ใช้ npm ci ให้ตรงตาม lockfile; ถ้า lockfile สร้างจากคนละ OS แล้วไม่ลงตัว ให้ถอยไป npm install
RUN npm ci || npm install
COPY . .
RUN npm run build

# ---------- runtime: เฉพาะ dependencies ฝั่ง server + ไฟล์ที่ build แล้ว ----------
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN (npm ci --omit=dev -w server || npm install --omit=dev -w server) && npm cache clean --force
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/server/migrations server/migrations
COPY --from=build /app/web/dist web/dist
WORKDIR /app/server
# Railway ส่ง PORT มาให้เอง (server อ่านจาก process.env.PORT)
EXPOSE 3001
CMD ["node", "dist/index.js"]
