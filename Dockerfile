FROM python:3.12-slim
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app app
# fail the build if the Building data did not make it in (an ignore rule once dropped it)
RUN test -f app/data/campus.json
COPY tools/serve.py tools/serve.py
CMD ["python", "tools/serve.py"]
