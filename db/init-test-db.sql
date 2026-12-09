-- Runs once when the Docker Postgres volume is first created.
-- Gives the test suite its own database so tests never touch real data.
CREATE DATABASE wallet_test;
