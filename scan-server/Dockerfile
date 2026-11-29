# Choir Practice scan server: Audiveris (optical music recognition) behind a small HTTP API.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ARG AUDIVERIS_VERSION=5.11.0
ARG TESSDATA_VERSION=4.1.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates wget python3 python3-venv fontconfig fonts-dejavu-core \
 && wget -q -O /tmp/audiveris.deb "https://github.com/Audiveris/audiveris/releases/download/${AUDIVERIS_VERSION}/Audiveris-${AUDIVERIS_VERSION}-ubuntu24.04-x86_64.deb" \
 && DEPS="$(dpkg-deb -f /tmp/audiveris.deb Depends | sed -e 's/([^)]*)//g' -e 's/|[^,]*//g' -e 's/,/ /g')" \
 && echo "Audiveris dependencies: $DEPS" \
 && if [ -n "$DEPS" ]; then apt-get install -y --no-install-recommends $DEPS; fi \
 && dpkg-deb -x /tmp/audiveris.deb / \
 && ls /opt/audiveris/bin \
 && rm /tmp/audiveris.deb && rm -rf /var/lib/apt/lists/*

# OCR languages for lyrics (Tesseract legacy models, as Audiveris needs them)
RUN mkdir -p /opt/tessdata \
 && for l in eng nld deu fra lat ita spa; do \
      wget -q -O /opt/tessdata/$l.traineddata "https://github.com/tesseract-ocr/tessdata/raw/${TESSDATA_VERSION}/$l.traineddata"; \
    done

RUN python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir fastapi==0.115.6 uvicorn==0.34.0 python-multipart==0.0.20 pymupdf==2.2

# Hugging Face runs the container as uid 1000 (the "ubuntu" user in this image)
USER ubuntu
ENV HOME=/home/ubuntu \
    TESSDATA_PREFIX=/opt/tessdata \
    GDK_SCALE=1 \
    JAVA_TOOL_OPTIONS="-Djava.awt.headless=true -Xmx6g" \
    AUDIVERIS=/opt/audiveris/bin/Audiveris \
    AUDIVERIS_VERSION=${AUDIVERIS_VERSION} \
    OCR_LANGS=eng+nld+deu+fra+lat+ita+spa
WORKDIR /home/ubuntu/app
RUN /opt/audiveris/bin/Audiveris -batch -version
COPY --chown=ubuntu app.py .
EXPOSE 7860
CMD ["sh", "-c", "exec /opt/venv/bin/uvicorn app:app --host 0.0.0.0 --port ${PORT:-7860}"]
