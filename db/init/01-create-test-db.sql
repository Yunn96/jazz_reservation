-- 자동 테스트는 개발용 DB(jazz)가 아니라 이 DB(jazz_test)만 쓴다.
-- 테스트마다 이 안에 임시 스키마를 만들고 끝나면 지운다.
CREATE DATABASE jazz_test OWNER jazz;
