# haber verifier. Runs tiers S, 0, 1, 2, 3, 5 on one submission file. Build from the repo root:
#   docker build -f verifier/Dockerfile -t haber-verifier .
FROM python:3.12.8-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN useradd --create-home --uid 10001 verifier
WORKDIR /opt/haber
COPY verifier/requirements.txt verifier/requirements.txt
RUN pip install --no-cache-dir -r verifier/requirements.txt
COPY verifier/haber_verifier verifier/haber_verifier
COPY packages/schema/schemas packages/schema/schemas
COPY safety safety
COPY campaigns campaigns
COPY tasks tasks
COPY datasets datasets
ENV PYTHONPATH=/opt/haber/verifier HABER_VERIFIER_HOME=/opt/haber
USER verifier
# The repo under test is mounted read-only at /repo and is treated strictly as data.
ENTRYPOINT ["python", "-m", "haber_verifier"]
