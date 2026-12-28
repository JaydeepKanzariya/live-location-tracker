# syntax=docker/dockerfile:1.7

# Production Keycloak 26 image (§5.5):
# Bakes the Phase 3.2 `signal` login theme BEFORE `kc.sh build` so `start --optimized` serves
# the themed login page with theme caching enabled and zero `.ftl` template overrides.

FROM quay.io/keycloak/keycloak:26.8.4-2@sha256:d6fa62cdbf02f731d58ecc23d26dc90d3696a7bd839d6452189ad19b454bb165 AS builder

ENV KC_DB=postgres
ENV KC_HEALTH_ENABLED=true
ENV KC_METRICS_ENABLED=true

COPY --chown=1000:0 infra/keycloak/themes/signal /opt/keycloak/themes/signal

RUN /opt/keycloak/bin/kc.sh build

FROM quay.io/keycloak/keycloak:26.8.4-2@sha256:d6fa62cdbf02f731d58ecc23d26dc90d3696a7bd839d6452189ad19b454bb165 AS runner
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
