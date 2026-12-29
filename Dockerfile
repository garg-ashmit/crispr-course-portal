# syntax=docker/dockerfile:1
FROM docker.io/library/node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && mkdir vendor && cp node_modules/pdfjs-dist/build/pdf.min.mjs node_modules/pdfjs-dist/build/pdf.worker.min.mjs node_modules/pdfjs-dist/LICENSE vendor/ && cp -r node_modules/pdfjs-dist/wasm vendor/ && rm vendor/wasm/quickjs* \
 && cp node_modules/jszip/dist/jszip.min.js node_modules/docx-preview/dist/docx-preview.min.js vendor/ && cp node_modules/@aiden0z/pptx-renderer/dist/aiden0z-pptx-renderer.browser.es.js vendor/pptx-renderer.js \
 && for p in jszip docx-preview @aiden0z/pptx-renderer; do echo "== $p"; cat node_modules/$p/LICENSE*; done > vendor/viewers-LICENSES.txt \
 && npm prune --omit=dev && rm -rf node_modules/pdfjs-dist node_modules/@napi-rs   # only its two browser files are used

FROM docker.io/library/node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75
ENV NODE_ENV=production PORT=3000
# Patch the OS packages and drop the package managers: the app and the migration job start with plain "node".
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY public ./public
COPY --from=build /app/vendor/pdf.min.mjs /app/vendor/pdf.worker.min.mjs /app/vendor/jszip.min.js /app/vendor/docx-preview.min.js /app/vendor/pptx-renderer.js ./public/assets/
COPY --from=build /app/vendor/wasm ./public/assets/pdfjs
COPY --from=build /app/vendor/LICENSE ./public/pdfjs-LICENSE
COPY --from=build /app/vendor/viewers-LICENSES.txt ./public/viewers-LICENSES.txt
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# node is PID 1 and handles SIGTERM itself (see src/server.ts)
CMD ["node", "dist/server.js"]
