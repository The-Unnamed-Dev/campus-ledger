# Optional preinstalled image for app:verify. The same verified archives and
# extraction layout are used by the default Node-image job.
# docker build -f ci/android-builder.Dockerfile -t campus-ledger/android-builder .
FROM node:22.23.4-bookworm

WORKDIR /opt/campus-ledger-toolchain
COPY ci/install-android-toolchain.sh ci/android-toolchain.lock ./ci/
RUN bash ci/install-android-toolchain.sh --sdk-only \
 && rm -rf .android-toolchain-cache .android-toolchain-env.sh .disk-report.txt

ENV JAVA_HOME=/opt/campus-ledger-toolchain/.android-toolchain/jdk \
    ANDROID_HOME=/opt/campus-ledger-toolchain/.android-toolchain/sdk \
    ANDROID_SDK_ROOT=/opt/campus-ledger-toolchain/.android-toolchain/sdk \
    GRADLE_USER_HOME=/opt/gradle-home
ENV PATH=${JAVA_HOME}/bin:${ANDROID_HOME}/platform-tools:${ANDROID_HOME}/cmdline-tools/latest/bin:${PATH}
RUN java -version && mkdir -p "$GRADLE_USER_HOME"
