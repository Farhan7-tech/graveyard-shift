# Graveyard Shift verifier image.
#
# Build context (assembled by scripts/build-verifier-image.ts):
#   Dockerfile, job.sh, config.env  - the three files that define the image
#   target-src.tar                  - `git archive` of the target at its pinned base commit
#
# The image holds nothing from a candidate: no candidate test, no credentials, no tokens. The target is built once
# here, online, to fill a Maven repository at /opt/m2. After that the container only ever runs with --network none,
# reading /opt/m2 as the tail of a writable repository on its /work tmpfs.
ARG BASE_IMAGE=maven@sha256:193ed19a4806b4bbad65b2e8a2a9bbf901b6e216eb0d5761c70c2c4537cd53d7
FROM ${BASE_IMAGE}

ARG BASE_IMAGE
ARG BASE_COMMIT
ARG PIT_VERSION
ARG PIT_JUNIT5_PLUGIN_VERSION
ARG COMMONS_TEXT_VERSION
ARG COMMONS_LANG3_VERSION

LABEL org.opencontainers.image.title="graveyard-shift-verifier" \
      org.opencontainers.image.base.name="${BASE_IMAGE}" \
      org.opencontainers.image.revision="${BASE_COMMIT}"

# The job runs as this user. It owns nothing outside /work, so it cannot change the script or the seeded repository.
RUN groupadd --gid 10001 runner \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin runner \
    && mkdir -p /work /opt/verifier /opt/seed-info

# Owned by root and not writable by the runner.
COPY --chown=root:root job.sh /opt/verifier/job.sh
COPY --chown=root:root config.env /opt/verifier/config.env
RUN chmod 0555 /opt/verifier/job.sh && chmod 0444 /opt/verifier/config.env

COPY --chown=root:root target-src.tar /tmp/target-src.tar

# One online build at the base commit seeds /opt/m2: the full lifecycle with every check, the PIT jars, and the
# test class path. The launcher jar PIT needs is added when the project does not already bring one. The same layer
# records the seed information: the jars PIT runs with, in the order the baseline used, and the exact tool versions.
RUN set -eu \
    && : "${PIT_VERSION:?}" "${PIT_JUNIT5_PLUGIN_VERSION:?}" "${COMMONS_TEXT_VERSION:?}" "${COMMONS_LANG3_VERSION:?}" \
    && mkdir -p /opt/seed-src /opt/m2 \
    && tar -x -f /tmp/target-src.tar -C /opt/seed-src \
    && rm -f /tmp/target-src.tar \
    && cd /opt/seed-src \
    && mvn -B -ntp -Dmaven.repo.local=/opt/m2 clean verify apache-rat:check checkstyle:check pmd:check spotbugs:check \
         -Dmaven.javadoc.skip=true \
    && for coordinate in \
         "org.pitest:pitest:${PIT_VERSION}" \
         "org.pitest:pitest-entry:${PIT_VERSION}" \
         "org.pitest:pitest-command-line:${PIT_VERSION}" \
         "org.pitest:pitest-html-report:${PIT_VERSION}" \
         "org.pitest:pitest-junit5-plugin:${PIT_JUNIT5_PLUGIN_VERSION}" \
         "org.apache.commons:commons-text:${COMMONS_TEXT_VERSION}" \
         "org.apache.commons:commons-lang3:${COMMONS_LANG3_VERSION}"; do \
         mvn -B -ntp -Dmaven.repo.local=/opt/m2 dependency:get "-Dartifact=${coordinate}"; \
       done \
    && mvn -B -ntp -Dmaven.repo.local=/opt/m2 dependency:build-classpath -DincludeScope=test \
         -Dmdep.outputFile=/opt/m2/test.cp \
    && if ! tr ':' '\n' </opt/m2/test.cp | grep -q '/junit-platform-launcher-[0-9][^/]*\.jar$'; then \
         engine=$(tr ':' '\n' </opt/m2/test.cp \
           | sed -n 's|.*/junit-platform-engine-\([0-9][^/]*\)\.jar$|\1|p' \
           | head -n 1); \
         test -n "${engine}"; \
         mvn -B -ntp -Dmaven.repo.local=/opt/m2 dependency:get \
           "-Dartifact=org.junit.platform:junit-platform-launcher:${engine}"; \
         printf '%s' "${engine}" >/opt/seed-info/junit-platform-launcher-added.txt; \
       fi \
    && cd / \
    && rm -rf /opt/seed-src \
    && jar() { \
         local group=$1 artifact=$2 version=$3; \
         printf '/opt/m2/%s/%s/%s/%s-%s.jar' "$(printf '%s' "${group}" | tr . /)" "${artifact}" "${version}" \
           "${artifact}" "${version}"; \
       } \
    && { \
         jar org.pitest pitest "${PIT_VERSION}"; printf ':'; \
         jar org.pitest pitest-entry "${PIT_VERSION}"; printf ':'; \
         jar org.pitest pitest-command-line "${PIT_VERSION}"; printf ':'; \
         jar org.pitest pitest-html-report "${PIT_VERSION}"; printf ':'; \
         jar org.pitest pitest-junit5-plugin "${PIT_JUNIT5_PLUGIN_VERSION}"; printf ':'; \
         jar org.apache.commons commons-text "${COMMONS_TEXT_VERSION}"; printf ':'; \
         jar org.apache.commons commons-lang3 "${COMMONS_LANG3_VERSION}"; \
         if [ -f /opt/seed-info/junit-platform-launcher-added.txt ]; then \
           printf ':'; \
           jar org.junit.platform junit-platform-launcher \
             "$(cat /opt/seed-info/junit-platform-launcher-added.txt)"; \
         fi; \
       } >/opt/seed-info/pit-classpath.txt \
    && for path in $(tr ':' ' ' </opt/seed-info/pit-classpath.txt); do test -f "${path}"; done \
    && { \
         echo "base_image=${BASE_IMAGE}"; \
         echo "base_commit=${BASE_COMMIT}"; \
         echo "pit=${PIT_VERSION}"; \
         echo "pit_junit5_plugin=${PIT_JUNIT5_PLUGIN_VERSION}"; \
         echo "commons_text=${COMMONS_TEXT_VERSION}"; \
         echo "commons_lang3=${COMMONS_LANG3_VERSION}"; \
         echo "java=$(java -version 2>&1 | head -n 1)"; \
         echo "maven=$(mvn --version | head -n 1)"; \
       } >/opt/seed-info/versions.txt \
    && chown -R root:root /opt/m2 /opt/seed-info /opt/verifier \
    && chmod -R go-w /opt/m2 /opt/seed-info /opt/verifier

USER 10001:10001
WORKDIR /work
ENTRYPOINT ["bash"]
