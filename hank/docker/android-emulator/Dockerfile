# Headless Android emulator for a Linux host with KVM (a NAS, a server). x86_64 image, so it runs at
# near native speed under /dev/kvm; run it with --network host and --device /dev/kvm (see run.sh).
FROM debian:bookworm-slim
ARG API=35
ARG TAG=google_apis
ARG AVD=haven_phone
ARG CMDLINE_TOOLS=11076708
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip openjdk-17-jre-headless procps iproute2 \
      libpulse0 libgl1 libnss3 libxcomposite1 libxcursor1 libxi6 libxtst6 libasound2 libxkbfile1 \
      libdbus-1-3 libxdamage1 libxrandr2 libxfixes3 libxext6 libx11-6 libxrender1 libxshmfence1 libgbm1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10002 emu
USER emu
ENV ANDROID_HOME=/home/emu/sdk ANDROID_SDK_ROOT=/home/emu/sdk
RUN mkdir -p $ANDROID_HOME/cmdline-tools && cd /tmp \
    && curl -fsSL -o t.zip https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS}_latest.zip \
    && unzip -q t.zip && mv cmdline-tools $ANDROID_HOME/cmdline-tools/latest && rm t.zip \
    && yes | $ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager --licenses >/dev/null \
    && $ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager "platform-tools" "emulator" "system-images;android-${API};${TAG};x86_64"
ENV PATH=$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH
# Same shape as a mid-range phone: 1080x2400 at 420 dpi, 2 GB, a 6 GB data partition.
RUN echo no | avdmanager create avd -n ${AVD} -k "system-images;android-${API};${TAG};x86_64" -d pixel_6 --force 2>/dev/null \
    || echo no | $ANDROID_HOME/cmdline-tools/latest/bin/avdmanager create avd -n ${AVD} -k "system-images;android-${API};${TAG};x86_64" -d pixel_6 --force \
    ; printf 'hw.ramSize=2048\nhw.lcd.width=1080\nhw.lcd.height=2400\nhw.lcd.density=420\ndisk.dataPartition.size=6G\nhw.gpu.enabled=yes\nhw.keyboard=yes\n' >> /home/emu/.android/avd/${AVD}.avd/config.ini
COPY --chown=emu entry.sh /home/emu/entry.sh
ENTRYPOINT ["/home/emu/entry.sh"]
