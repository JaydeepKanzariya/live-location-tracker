# syntax=docker/dockerfile:1.7

# Production Keycloak 26 image (§5.5):
# Bakes the Phase 3.2 `signal` login theme BEFORE `kc.sh build` so `start --optimized` serves
# the themed login page with theme caching enabled and zero `.ftl` template overrides.

FROM quay.io/keycloak/keycloak:26.0.7@sha256:4388e2379b7e870a447adbe7b80bd61f5fbf04e925832b19669fda4957f05a81 AS builder

ENV KC_DB=postgres
ENV KC_HEALTH_ENABLED=true
ENV KC_METRICS_ENABLED=true

COPY --chown=1000:0 infra/keycloak/themes/signal /opt/keycloak/themes/signal

RUN /opt/keycloak/bin/kc.sh build

FROM quay.io/keycloak/keycloak:26.0.7@sha256:4388e2379b7e870a447adbe7b80bd61f5fbf04e925832b19669fda4957f05a81 AS runner
ARG OCI_SOURCE=https://github.com/JaydeepKanzariya/live-location-tracker
ARG OCI_REVISION=unknown
LABEL org.opencontainers.image.source="${OCI_SOURCE}" \
      org.opencontainers.image.revision="${OCI_REVISION}" \
      org.opencontainers.image.title="live-location-tracker-keycloak" \
      org.opencontainers.image.description="Optimized production Keycloak 26 with Signal login theme"

COPY --from=builder /opt/keycloak/ /opt/keycloak/

USER 1000
EXPOSE 8080 9000
ENTRYPOINT ["/opt/keycloak/bin/kc.sh"]
CMD ["start", "--optimized"]
