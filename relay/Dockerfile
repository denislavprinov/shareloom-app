FROM rust:1.99.1-slim-trixie AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked

FROM debian:trixie-20261005-slim
RUN useradd --system --uid 10001 --no-create-home relay
COPY --from=build /src/target/release/shareloom-relay /usr/local/bin/shareloom-relay
USER relay
ENV SPEED_BIND=0.0.0.0:8080
EXPOSE 8080 3340 7842/udp
ENTRYPOINT ["/usr/local/bin/shareloom-relay"]
