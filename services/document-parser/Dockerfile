# The native document-parser server (plan 041). Build context: services/document-parser.
#
#   docker build -t neore-document-parser .
#   docker build --build-arg OCR=1 -t neore-document-parser:ocr .
#   docker run --rm -p 18080:8080 neore-document-parser
#
# OCR=1 builds `--features native,ocr` and adds Tesseract (English and German) to the image.

FROM rust:1-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d AS build
ARG OCR=0
# Tesseract is built from source by xberg's `ocr` feature, which needs cmake and libclang.
RUN if [ "$OCR" = 1 ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends cmake clang libclang-dev \
      && rm -rf /var/lib/apt/lists/*; \
    fi
# The page-orientation model xberg's `auto-rotate-tract` loads (see `src/native/orientation.rs`): the pinned file
# of the pinned revision, in the Hugging Face cache layout, checked against its SHA-256. The runtime image has no
# network use for it: it reads this directory with `HF_HUB_OFFLINE=1`. Update the three with an xberg bump.
ARG ORIENTATION_REVISION=bc5ec866cf0e798e667808dfa51b0ba8ad0dafc8
ARG ORIENTATION_SHA256=6b742aebce6f0f7f71f747931ac7becfc7c96c51641e14943b291eeb334e7947
RUN mkdir -p /opt/xberg-models \
    && if [ "$OCR" = 1 ]; then \
         dir=/opt/xberg-models/hub/models--xberg-io--paddleocr-onnx-models/snapshots/$ORIENTATION_REVISION/v2/classifiers \
         && mkdir -p "$dir" \
         && curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 3 \
              --output "$dir/PP-LCNet_x1_0_doc_ori.onnx" \
              "https://huggingface.co/xberg-io/paddleocr-onnx-models/resolve/$ORIENTATION_REVISION/v2/classifiers/PP-LCNet_x1_0_doc_ori.onnx" \
         && echo "$ORIENTATION_SHA256  $dir/PP-LCNet_x1_0_doc_ori.onnx" | sha256sum --check --strict - \
         && chmod -R a+rX /opt/xberg-models; \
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

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
ARG OCR=0
# qpdf cuts a long PDF into slices. `ca-certificates` (OCR only) is for the Hugging Face client xberg builds to read the
# orientation model from the cache: without a certificate store its construction fails, even offline. No curl: the HEALTHCHECK is the server's own subcommand.
RUN apt-get update \
    && apt-get install -y --no-install-recommends qpdf \
    && if [ "$OCR" = 1 ]; then \
         apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu ca-certificates; \
       fi \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home parser
COPY --from=build /src/target/native/server /usr/local/bin/server
COPY --from=build /opt/xberg-models /opt/xberg-models
USER parser
ENV PORT=8080 \
    DOC_PARSER_JOBS_DIR=/tmp/jobs \
    HF_HOME=/opt/xberg-models \
    HF_HUB_OFFLINE=1
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/server", "--healthcheck"]
ENTRYPOINT ["/usr/local/bin/server"]
