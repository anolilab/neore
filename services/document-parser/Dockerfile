# The native document-parser server (plan 041). Build context: services/document-parser.
#
#   docker build -t neore-document-parser .
#   docker build --build-arg OCR=1 -t neore-document-parser:ocr .
#   docker run --rm -p 18080:8080 neore-document-parser
#
# OCR=1 builds `--features native,ocr` and adds Tesseract (English and German) to the image.

FROM rust:1-bookworm AS build
ARG OCR=0
# Tesseract is built from source by xberg's `ocr` feature, which needs cmake and libclang.
RUN if [ "$OCR" = 1 ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends cmake clang libclang-dev \
      && rm -rf /var/lib/apt/lists/*; \
    fi
WORKDIR /src
# The manifest names the vendored crates (`[patch.crates-io]`) and the integration test, so all are
# part of the build even though only the server is built. The dependencies are built first, against
# stub sources, in a layer of their own: it is reused (and cached by CI) until a manifest, the
# lockfile or a vendored crate changes, and an edit to `src/` rebuilds only this crate.
COPY Cargo.toml Cargo.lock ./
COPY vendor ./vendor
RUN mkdir -p src/bin tests \
    && touch src/lib.rs tests/native_server.rs \
    && echo 'fn main() {}' > src/bin/server.rs
RUN FEATURES=native; [ "$OCR" = 1 ] && FEATURES=native,ocr; \
    cargo build --locked --profile native --no-default-features --features "$FEATURES" --bin server
COPY tests ./tests
COPY src ./src
# The stubs are older than the real files, but a layer's file times are not to be trusted.
RUN touch src/lib.rs src/bin/server.rs \
    && FEATURES=native; [ "$OCR" = 1 ] && FEATURES=native,ocr; \
    cargo build --locked --profile native --no-default-features --features "$FEATURES" --bin server

FROM debian:bookworm-slim
ARG OCR=0
# qpdf cuts a long PDF into slices. No curl: the HEALTHCHECK is the server's own subcommand.
RUN apt-get update \
    && apt-get install -y --no-install-recommends qpdf \
    && if [ "$OCR" = 1 ]; then \
         apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu; \
       fi \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home parser
COPY --from=build /src/target/native/server /usr/local/bin/server
USER parser
ENV PORT=8080 \
    DOC_PARSER_JOBS_DIR=/tmp/jobs
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/server", "--healthcheck"]
ENTRYPOINT ["/usr/local/bin/server"]
