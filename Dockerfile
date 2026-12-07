# pacs-server: a static musl binary on an empty image, with only the CA bundle that S3 over
# HTTPS needs. Runs as an unprivileged user; index and files in /data.

# The product's name the build writes where the server names itself (docs/building.md,
# "Another name"): `--build-arg PACS_PRODUCT_NAME=...`, e.g. for a double-blind review.
ARG PACS_PRODUCT_NAME=pacs-rs

# The web interface (ui/), built here and embedded in the binary by build.rs.
FROM node:24.22.0-alpine3.24 AS ui
ARG PACS_PRODUCT_NAME
WORKDIR /ui
COPY ui/package.json ui/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY ui/ ./
RUN VITE_PRODUCT_NAME="$PACS_PRODUCT_NAME" npm run build

FROM rust:1.99.1-alpine3.24 AS build
ARG PACS_PRODUCT_NAME
ENV PACS_PRODUCT_NAME=$PACS_PRODUCT_NAME
# gcc for the C some crates build (mimalloc, SQLite, ring), linked in statically.
RUN apk add --no-cache musl-dev gcc
WORKDIR /src
COPY . .
COPY --from=ui /ui/dist ui/dist
RUN cargo build --release --locked -p pacs-server -p pacs-dimse --features pacs-dimse/tools \
    && mkdir -p /out/data /out/tmp

# The DIMSE command-line tools, for the release archives: `--target tools`. Not in the image.
FROM scratch AS tools
COPY --from=build /src/target/release/echoscu /src/target/release/storescu \
     /src/target/release/storescp /src/target/release/findscu \
     /src/target/release/movescu /src/target/release/getscu /

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /src/target/release/pacs-server /pacs-server
COPY --from=build --chown=10001:10001 /out/data /data
# The system's temporary folder, which a scratch image does not have: where large data sets
# arriving over DIMSE are spooled unless PACS_DIMSE_SPOOL_DIR says elsewhere. The user's own,
# as /data is.
COPY --from=build --chown=10001:10001 /out/tmp /tmp
USER 10001:10001
ENV PACS_LISTEN=0.0.0.0:8080 \
    PACS_INDEX=/data/index.sqlite \
    PACS_STORAGE=file:/data/files \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=6s --start-period=5s CMD ["/pacs-server", "--healthcheck"]
ENTRYPOINT ["/pacs-server"]
