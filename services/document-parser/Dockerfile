# Native document-parser server (spike). Build context: services/document-parser.
#   docker build -t neore-document-parser .
#   docker build -t neore-document-parser:ocr --build-arg FEATURES=ocr --build-arg OCR=1 .
FROM rust:1-bookworm AS build
ARG FEATURES=native
ARG OCR=0
RUN if [ "$OCR" = 1 ]; then apt-get update && apt-get install -y --no-install-recommends cmake clang libclang-dev && rm -rf /var/lib/apt/lists/*; fi
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --locked --release --no-default-features --features "$FEATURES" --bin server

FROM debian:bookworm-slim
ARG OCR=0
RUN apt-get update \
 && apt-get install -y --no-install-recommends qpdf ca-certificates \
 && if [ "$OCR" = 1 ]; then apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu; fi \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --create-home parser
COPY --from=build /src/target/release/server /usr/local/bin/server
USER parser
ENV PORT=8080
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/server"]
