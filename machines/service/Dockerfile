FROM python:3.13-slim
WORKDIR /app
COPY pyproject.toml LICENSE README.md report.py /tmp/relay-machines-src/
COPY relay_machines /tmp/relay-machines-src/relay_machines
RUN pip install --no-cache-dir /tmp/relay-machines-src && rm -rf /tmp/relay-machines-src
ENV RELAY_MACHINES_DB=/data/devices.json
ENV HUB_SELF_REPORT=0
CMD ["python", "-m", "relay_machines"]
