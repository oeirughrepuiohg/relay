FROM python:3.13-slim
WORKDIR /app
RUN pip install --no-cache-dir mcp==2.3.0
COPY report.py ./report.py
COPY relay_machines ./relay_machines
ENV RELAY_MACHINES_DB=/data/devices.json
ENV HUB_SELF_REPORT=0
CMD ["python", "-m", "relay_machines"]
