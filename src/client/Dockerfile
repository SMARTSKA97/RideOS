FROM node:26-alpine AS build
WORKDIR /app/src/client
COPY src/client/package.json src/client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY src/workout /app/src/workout
COPY src/client/ ./
RUN npm run build

FROM nginx:1.27-alpine
COPY src/client/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/src/client/dist/rideos/browser /usr/share/nginx/html
EXPOSE 80
