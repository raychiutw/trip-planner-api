WITH
  boxes (code, south, north, west, east) AS (VALUES
    ('TW', 21.8, 25.4, 119.2, 122.1),
    ('TW', 24.3, 24.6, 118.1, 118.5),
    ('TW', 26.1, 26.4, 119.8, 120.1),
    ('JP', 24, 30, 122.9, 131.5),
    ('JP', 30, 34.8, 128.5, 132.5),
    ('JP', 31, 45.6, 130, 146),
    ('KR', 33, 34, 124.5, 127),
    ('KR', 34, 38.7, 124.5, 129.6),
    ('KR', 37.4, 37.6, 130.7, 131),
    ('CN', 18, 53.6, 73.5, 119),
    ('CN', 25.4, 41, 119, 122.9),
    ('CN', 41, 53.6, 119, 135.1),
    ('HK', 22.15, 22.57, 113.8, 114.45),
    ('MO', 22.1, 22.22, 113.52, 113.6),
    ('MN', 41.5, 52.2, 87.7, 119.9),
    ('IN', 6.5, 35.7, 68.1, 97.4),
    ('TH', 5.6, 20.5, 97.3, 105.7),
    ('VN', 8.2, 23.4, 102.1, 109.5),
    ('KH', 10.4, 14.7, 102.3, 107.7),
    ('SG', 1.15, 1.48, 103.6, 104.1),
    ('MY', 0.85, 7.4, 99.6, 119.3),
    ('PH', 4.5, 21.2, 116.9, 126.7),
    ('ID', -11, 6, 95, 141.1),
    ('US', 24.4, 49.4, -125, -66.9),
    ('US', 18.9, 22.3, -160.3, -154.8),
    ('CA', 41.7, 83.1, -141, -52.6),
    ('GU', 13.2, 13.7, 144.6, 145),
    ('MP', 14.1, 20.6, 144.8, 146.1),
    ('PW', 2.8, 8.2, 131.1, 134.8),
    ('AU', -44, -10, 112.9, 153.7),
    ('NZ', -47.4, -34.3, 166.4, 178.6)
  ),
  by_address AS (
    SELECT id, lat, lng, CASE
      WHEN instr(address, '台灣') > 0 OR instr(address, '臺灣') > 0 OR address LIKE '%Taiwan%' THEN 'TW'
      WHEN instr(address, '日本') > 0 OR address LIKE '%Japan%' THEN 'JP'
      WHEN instr(address, '香港') > 0 OR address LIKE '%Hong Kong%' THEN 'HK'
      WHEN instr(address, '澳門') > 0 OR instr(address, '澳门') > 0 OR address LIKE '%Macau%' OR address LIKE '%Macao%' THEN 'MO'
      WHEN instr(address, '대한민국') > 0 OR instr(address, '한국') > 0 OR instr(address, '韓國') > 0 OR instr(address, '韓国') > 0 OR address LIKE '%Korea%' THEN 'KR'
      WHEN instr(address, '泰國') > 0 OR instr(address, '泰国') > 0 OR address LIKE '%Thailand%' THEN 'TH'
      WHEN instr(address, '越南') > 0 OR address LIKE '%Vietnam%' OR address LIKE '%Viet Nam%' THEN 'VN'
      WHEN instr(address, '新加坡') > 0 OR address LIKE '%Singapore%' THEN 'SG'
      WHEN instr(address, '馬來西亞') > 0 OR instr(address, '马来西亚') > 0 OR address LIKE '%Malaysia%' THEN 'MY'
      WHEN instr(address, '菲律賓') > 0 OR instr(address, '菲律宾') > 0 OR address LIKE '%Philippines%' THEN 'PH'
      WHEN instr(address, '印尼') > 0 OR instr(address, '印度尼西亞') > 0 OR instr(address, '印度尼西亚') > 0 OR address LIKE '%Indonesia%' THEN 'ID'
      WHEN instr(address, '柬埔寨') > 0 OR address LIKE '%Cambodia%' THEN 'KH'
      WHEN instr(address, '關島') > 0 OR instr(address, '关岛') > 0 OR address LIKE '%Guam%' THEN 'GU'
      WHEN instr(address, '塞班') > 0 OR address LIKE '%Saipan%' OR address LIKE '%Northern Mariana%' THEN 'MP'
      WHEN instr(address, '帛琉') > 0 OR address LIKE '%Palau%' THEN 'PW'
      WHEN instr(address, '美國') > 0 OR instr(address, '美国') > 0 OR address LIKE '%, USA%' OR address LIKE '%United States%' THEN 'US'
      WHEN instr(address, '加拿大') > 0 OR address LIKE '%Canada%' THEN 'CA'
      WHEN instr(address, '澳洲') > 0 OR instr(address, '澳大利亞') > 0 OR instr(address, '澳大利亚') > 0 OR address LIKE '%Australia%' THEN 'AU'
      WHEN instr(address, '紐西蘭') > 0 OR instr(address, '新西兰') > 0 OR address LIKE '%New Zealand%' THEN 'NZ'
      WHEN instr(address, '英國') > 0 OR instr(address, '英国') > 0 OR address LIKE '%United Kingdom%' THEN 'GB'
      WHEN instr(address, '法國') > 0 OR instr(address, '法国') > 0 OR address LIKE '%France%' THEN 'FR'
      WHEN instr(address, '德國') > 0 OR instr(address, '德国') > 0 OR address LIKE '%Germany%' OR address LIKE '%Deutschland%' THEN 'DE'
      WHEN instr(address, '義大利') > 0 OR instr(address, '意大利') > 0 OR address LIKE '%Italy%' OR address LIKE '%Italia%' THEN 'IT'
      WHEN instr(address, '西班牙') > 0 OR address LIKE '%Spain%' OR address LIKE '%España%' THEN 'ES'
      WHEN instr(address, '荷蘭') > 0 OR instr(address, '荷兰') > 0 OR address LIKE '%Netherlands%' THEN 'NL'
      WHEN instr(address, '奧地利') > 0 OR instr(address, '奥地利') > 0 OR address LIKE '%Austria%' OR address LIKE '%Österreich%' THEN 'AT'
      WHEN instr(address, '瑞士') > 0 OR address LIKE '%Switzerland%' OR address LIKE '%Schweiz%' OR address LIKE '%Suisse%' THEN 'CH'
      WHEN instr(address, '捷克') > 0 OR address LIKE '%Czech%' THEN 'CZ'
      WHEN instr(address, '冰島') > 0 OR instr(address, '冰岛') > 0 OR address LIKE '%Iceland%' THEN 'IS'
      WHEN instr(address, '土耳其') > 0 OR address LIKE '%Türkiye%' OR address LIKE '%Turkey%' THEN 'TR'
      WHEN instr(address, '阿聯') > 0 OR instr(address, '阿联') > 0 OR address LIKE '%United Arab Emirates%' THEN 'AE'
      WHEN instr(address, '印度') > 0 OR address LIKE '%India%' THEN 'IN'
      WHEN instr(address, '中國') > 0 OR instr(address, '中国') > 0 OR address LIKE '%China%' THEN 'CN'
      WHEN instr(address, '蒙古國') > 0 OR instr(address, '蒙古国') > 0 OR address LIKE '%Mongolia%' THEN 'MN'
      WHEN instr(address, '〒') > 0 OR instr(address, '丁目') > 0 OR instr(address, '番地') > 0 OR instr(address, '県') > 0 OR instr(address, '東京都') > 0 OR instr(address, '大阪府') > 0 OR instr(address, '京都府') > 0 OR instr(address, '北海道') > 0 OR instr(address, '沖繩') > 0 OR instr(address, '沖縄') > 0 OR address LIKE '%chōme%' OR address LIKE '%chome%' OR address || ' ' LIKE '%, Hokkaido %' OR address || ' ' LIKE '%, Aomori %' OR address || ' ' LIKE '%, Iwate %' OR address || ' ' LIKE '%, Miyagi %' OR address || ' ' LIKE '%, Akita %' OR address || ' ' LIKE '%, Yamagata %' OR address || ' ' LIKE '%, Fukushima %' OR address || ' ' LIKE '%, Ibaraki %' OR address || ' ' LIKE '%, Tochigi %' OR address || ' ' LIKE '%, Gunma %' OR address || ' ' LIKE '%, Saitama %' OR address || ' ' LIKE '%, Chiba %' OR address || ' ' LIKE '%, Tokyo %' OR address || ' ' LIKE '%, Kanagawa %' OR address || ' ' LIKE '%, Niigata %' OR address || ' ' LIKE '%, Toyama %' OR address || ' ' LIKE '%, Ishikawa %' OR address || ' ' LIKE '%, Fukui %' OR address || ' ' LIKE '%, Yamanashi %' OR address || ' ' LIKE '%, Nagano %' OR address || ' ' LIKE '%, Gifu %' OR address || ' ' LIKE '%, Shizuoka %' OR address || ' ' LIKE '%, Aichi %' OR address || ' ' LIKE '%, Mie %' OR address || ' ' LIKE '%, Shiga %' OR address || ' ' LIKE '%, Kyoto %' OR address || ' ' LIKE '%, Osaka %' OR address || ' ' LIKE '%, Hyogo %' OR address || ' ' LIKE '%, Nara %' OR address || ' ' LIKE '%, Wakayama %' OR address || ' ' LIKE '%, Tottori %' OR address || ' ' LIKE '%, Shimane %' OR address || ' ' LIKE '%, Okayama %' OR address || ' ' LIKE '%, Hiroshima %' OR address || ' ' LIKE '%, Yamaguchi %' OR address || ' ' LIKE '%, Tokushima %' OR address || ' ' LIKE '%, Kagawa %' OR address || ' ' LIKE '%, Ehime %' OR address || ' ' LIKE '%, Kochi %' OR address || ' ' LIKE '%, Fukuoka %' OR address || ' ' LIKE '%, Saga %' OR address || ' ' LIKE '%, Nagasaki %' OR address || ' ' LIKE '%, Kumamoto %' OR address || ' ' LIKE '%, Oita %' OR address || ' ' LIKE '%, Miyazaki %' OR address || ' ' LIKE '%, Kagoshima %' OR address || ' ' LIKE '%, Okinawa %' THEN 'JP'
      WHEN instr(address, '臺北市') > 0 OR instr(address, '台北市') > 0 OR instr(address, '新北市') > 0 OR instr(address, '桃園市') > 0 OR instr(address, '臺中市') > 0 OR instr(address, '台中市') > 0 OR instr(address, '臺南市') > 0 OR instr(address, '台南市') > 0 OR instr(address, '高雄市') > 0 OR instr(address, '基隆市') > 0 OR instr(address, '新竹市') > 0 OR instr(address, '新竹縣') > 0 OR instr(address, '苗栗縣') > 0 OR instr(address, '彰化縣') > 0 OR instr(address, '南投縣') > 0 OR instr(address, '雲林縣') > 0 OR instr(address, '嘉義市') > 0 OR instr(address, '嘉義縣') > 0 OR instr(address, '屏東縣') > 0 OR instr(address, '宜蘭縣') > 0 OR instr(address, '花蓮縣') > 0 OR instr(address, '臺東縣') > 0 OR instr(address, '台東縣') > 0 OR instr(address, '澎湖縣') > 0 OR instr(address, '金門縣') > 0 OR instr(address, '連江縣') > 0 THEN 'TW'
      WHEN instr(address, '서울') > 0 OR instr(address, '부산') > 0 OR instr(address, '제주') > 0 OR address LIKE '%Seoul%' OR address LIKE '%Busan%' OR address LIKE '%Jeju%' THEN 'KR'
      WHEN instr(address, '上海市') > 0 OR instr(address, '北京市') > 0 OR instr(address, '天津市') > 0 OR instr(address, '重庆市') > 0 OR instr(address, '重慶市') > 0 OR instr(address, '广东省') > 0 OR instr(address, '浙江省') > 0 OR instr(address, '江苏省') > 0 OR instr(address, '福建省') > 0 OR instr(address, '四川省') > 0 OR instr(address, '云南省') > 0 OR instr(address, '海南省') > 0 OR instr(address, '湖南省') > 0 OR instr(address, '湖北省') > 0 OR instr(address, '山东省') > 0 OR instr(address, '河南省') > 0 OR instr(address, '河北省') > 0 OR instr(address, '陕西省') > 0 OR instr(address, '辽宁省') > 0 OR instr(address, '吉林省') > 0 OR instr(address, '黑龙江省') > 0 OR instr(address, '安徽省') > 0 OR instr(address, '江西省') > 0 OR instr(address, '贵州省') > 0 OR instr(address, '甘肃省') > 0 OR instr(address, '山西省') > 0 OR address LIKE '%Shanghai%' OR address LIKE '%Beijing%' THEN 'CN'
    END AS code
    FROM pois
  ),
  by_place AS (
    SELECT a.id, a.code,
      (SELECT COUNT(DISTINCT b.code) FROM boxes b WHERE a.lat BETWEEN b.south AND b.north AND a.lng BETWEEN b.west AND b.east) AS box_count,
      (SELECT MIN(b.code) FROM boxes b WHERE a.lat BETWEEN b.south AND b.north AND a.lng BETWEEN b.west AND b.east) AS box_code,
      EXISTS (SELECT 1 FROM boxes b WHERE b.code = a.code AND a.lat BETWEEN b.south AND b.north AND a.lng BETWEEN b.west AND b.east) AS address_in_box
    FROM by_address a
  ),
  resolved AS (
    SELECT id, CASE
      WHEN code IS NOT NULL AND (box_count = 0 OR address_in_box) THEN code
      WHEN code IS NULL AND box_count = 1 THEN box_code
    END AS country
    FROM by_place
  )
UPDATE pois SET country = resolved.country
FROM resolved
WHERE resolved.id = pois.id AND resolved.country IS NOT NULL AND pois.country IS NOT resolved.country;

WITH
  boxes (code, south, north, west, east) AS (VALUES
    ('TW', 21.8, 25.4, 119.2, 122.1),
    ('TW', 24.3, 24.6, 118.1, 118.5),
    ('TW', 26.1, 26.4, 119.8, 120.1),
    ('JP', 24, 30, 122.9, 131.5),
    ('JP', 30, 34.8, 128.5, 132.5),
    ('JP', 31, 45.6, 130, 146),
    ('KR', 33, 34, 124.5, 127),
    ('KR', 34, 38.7, 124.5, 129.6),
    ('KR', 37.4, 37.6, 130.7, 131),
    ('CN', 18, 53.6, 73.5, 119),
    ('CN', 25.4, 41, 119, 122.9),
    ('CN', 41, 53.6, 119, 135.1),
    ('HK', 22.15, 22.57, 113.8, 114.45),
    ('MO', 22.1, 22.22, 113.52, 113.6),
    ('MN', 41.5, 52.2, 87.7, 119.9),
    ('IN', 6.5, 35.7, 68.1, 97.4),
    ('TH', 5.6, 20.5, 97.3, 105.7),
    ('VN', 8.2, 23.4, 102.1, 109.5),
    ('KH', 10.4, 14.7, 102.3, 107.7),
    ('SG', 1.15, 1.48, 103.6, 104.1),
    ('MY', 0.85, 7.4, 99.6, 119.3),
    ('PH', 4.5, 21.2, 116.9, 126.7),
    ('ID', -11, 6, 95, 141.1),
    ('US', 24.4, 49.4, -125, -66.9),
    ('US', 18.9, 22.3, -160.3, -154.8),
    ('CA', 41.7, 83.1, -141, -52.6),
    ('GU', 13.2, 13.7, 144.6, 145),
    ('MP', 14.1, 20.6, 144.8, 146.1),
    ('PW', 2.8, 8.2, 131.1, 134.8),
    ('AU', -44, -10, 112.9, 153.7),
    ('NZ', -47.4, -34.3, 166.4, 178.6)
  ),
  by_address AS (
    SELECT id, lat, lng, CASE
      WHEN instr(address, '台灣') > 0 OR instr(address, '臺灣') > 0 OR address LIKE '%Taiwan%' THEN 'TW'
      WHEN instr(address, '日本') > 0 OR address LIKE '%Japan%' THEN 'JP'
      WHEN instr(address, '香港') > 0 OR address LIKE '%Hong Kong%' THEN 'HK'
      WHEN instr(address, '澳門') > 0 OR instr(address, '澳门') > 0 OR address LIKE '%Macau%' OR address LIKE '%Macao%' THEN 'MO'
      WHEN instr(address, '대한민국') > 0 OR instr(address, '한국') > 0 OR instr(address, '韓國') > 0 OR instr(address, '韓国') > 0 OR address LIKE '%Korea%' THEN 'KR'
      WHEN instr(address, '泰國') > 0 OR instr(address, '泰国') > 0 OR address LIKE '%Thailand%' THEN 'TH'
      WHEN instr(address, '越南') > 0 OR address LIKE '%Vietnam%' OR address LIKE '%Viet Nam%' THEN 'VN'
      WHEN instr(address, '新加坡') > 0 OR address LIKE '%Singapore%' THEN 'SG'
      WHEN instr(address, '馬來西亞') > 0 OR instr(address, '马来西亚') > 0 OR address LIKE '%Malaysia%' THEN 'MY'
      WHEN instr(address, '菲律賓') > 0 OR instr(address, '菲律宾') > 0 OR address LIKE '%Philippines%' THEN 'PH'
      WHEN instr(address, '印尼') > 0 OR instr(address, '印度尼西亞') > 0 OR instr(address, '印度尼西亚') > 0 OR address LIKE '%Indonesia%' THEN 'ID'
      WHEN instr(address, '柬埔寨') > 0 OR address LIKE '%Cambodia%' THEN 'KH'
      WHEN instr(address, '關島') > 0 OR instr(address, '关岛') > 0 OR address LIKE '%Guam%' THEN 'GU'
      WHEN instr(address, '塞班') > 0 OR address LIKE '%Saipan%' OR address LIKE '%Northern Mariana%' THEN 'MP'
      WHEN instr(address, '帛琉') > 0 OR address LIKE '%Palau%' THEN 'PW'
      WHEN instr(address, '美國') > 0 OR instr(address, '美国') > 0 OR address LIKE '%, USA%' OR address LIKE '%United States%' THEN 'US'
      WHEN instr(address, '加拿大') > 0 OR address LIKE '%Canada%' THEN 'CA'
      WHEN instr(address, '澳洲') > 0 OR instr(address, '澳大利亞') > 0 OR instr(address, '澳大利亚') > 0 OR address LIKE '%Australia%' THEN 'AU'
      WHEN instr(address, '紐西蘭') > 0 OR instr(address, '新西兰') > 0 OR address LIKE '%New Zealand%' THEN 'NZ'
      WHEN instr(address, '英國') > 0 OR instr(address, '英国') > 0 OR address LIKE '%United Kingdom%' THEN 'GB'
      WHEN instr(address, '法國') > 0 OR instr(address, '法国') > 0 OR address LIKE '%France%' THEN 'FR'
      WHEN instr(address, '德國') > 0 OR instr(address, '德国') > 0 OR address LIKE '%Germany%' OR address LIKE '%Deutschland%' THEN 'DE'
      WHEN instr(address, '義大利') > 0 OR instr(address, '意大利') > 0 OR address LIKE '%Italy%' OR address LIKE '%Italia%' THEN 'IT'
      WHEN instr(address, '西班牙') > 0 OR address LIKE '%Spain%' OR address LIKE '%España%' THEN 'ES'
      WHEN instr(address, '荷蘭') > 0 OR instr(address, '荷兰') > 0 OR address LIKE '%Netherlands%' THEN 'NL'
      WHEN instr(address, '奧地利') > 0 OR instr(address, '奥地利') > 0 OR address LIKE '%Austria%' OR address LIKE '%Österreich%' THEN 'AT'
      WHEN instr(address, '瑞士') > 0 OR address LIKE '%Switzerland%' OR address LIKE '%Schweiz%' OR address LIKE '%Suisse%' THEN 'CH'
      WHEN instr(address, '捷克') > 0 OR address LIKE '%Czech%' THEN 'CZ'
      WHEN instr(address, '冰島') > 0 OR instr(address, '冰岛') > 0 OR address LIKE '%Iceland%' THEN 'IS'
      WHEN instr(address, '土耳其') > 0 OR address LIKE '%Türkiye%' OR address LIKE '%Turkey%' THEN 'TR'
      WHEN instr(address, '阿聯') > 0 OR instr(address, '阿联') > 0 OR address LIKE '%United Arab Emirates%' THEN 'AE'
      WHEN instr(address, '印度') > 0 OR address LIKE '%India%' THEN 'IN'
      WHEN instr(address, '中國') > 0 OR instr(address, '中国') > 0 OR address LIKE '%China%' THEN 'CN'
      WHEN instr(address, '蒙古國') > 0 OR instr(address, '蒙古国') > 0 OR address LIKE '%Mongolia%' THEN 'MN'
      WHEN instr(address, '〒') > 0 OR instr(address, '丁目') > 0 OR instr(address, '番地') > 0 OR instr(address, '県') > 0 OR instr(address, '東京都') > 0 OR instr(address, '大阪府') > 0 OR instr(address, '京都府') > 0 OR instr(address, '北海道') > 0 OR instr(address, '沖繩') > 0 OR instr(address, '沖縄') > 0 OR address LIKE '%chōme%' OR address LIKE '%chome%' OR address || ' ' LIKE '%, Hokkaido %' OR address || ' ' LIKE '%, Aomori %' OR address || ' ' LIKE '%, Iwate %' OR address || ' ' LIKE '%, Miyagi %' OR address || ' ' LIKE '%, Akita %' OR address || ' ' LIKE '%, Yamagata %' OR address || ' ' LIKE '%, Fukushima %' OR address || ' ' LIKE '%, Ibaraki %' OR address || ' ' LIKE '%, Tochigi %' OR address || ' ' LIKE '%, Gunma %' OR address || ' ' LIKE '%, Saitama %' OR address || ' ' LIKE '%, Chiba %' OR address || ' ' LIKE '%, Tokyo %' OR address || ' ' LIKE '%, Kanagawa %' OR address || ' ' LIKE '%, Niigata %' OR address || ' ' LIKE '%, Toyama %' OR address || ' ' LIKE '%, Ishikawa %' OR address || ' ' LIKE '%, Fukui %' OR address || ' ' LIKE '%, Yamanashi %' OR address || ' ' LIKE '%, Nagano %' OR address || ' ' LIKE '%, Gifu %' OR address || ' ' LIKE '%, Shizuoka %' OR address || ' ' LIKE '%, Aichi %' OR address || ' ' LIKE '%, Mie %' OR address || ' ' LIKE '%, Shiga %' OR address || ' ' LIKE '%, Kyoto %' OR address || ' ' LIKE '%, Osaka %' OR address || ' ' LIKE '%, Hyogo %' OR address || ' ' LIKE '%, Nara %' OR address || ' ' LIKE '%, Wakayama %' OR address || ' ' LIKE '%, Tottori %' OR address || ' ' LIKE '%, Shimane %' OR address || ' ' LIKE '%, Okayama %' OR address || ' ' LIKE '%, Hiroshima %' OR address || ' ' LIKE '%, Yamaguchi %' OR address || ' ' LIKE '%, Tokushima %' OR address || ' ' LIKE '%, Kagawa %' OR address || ' ' LIKE '%, Ehime %' OR address || ' ' LIKE '%, Kochi %' OR address || ' ' LIKE '%, Fukuoka %' OR address || ' ' LIKE '%, Saga %' OR address || ' ' LIKE '%, Nagasaki %' OR address || ' ' LIKE '%, Kumamoto %' OR address || ' ' LIKE '%, Oita %' OR address || ' ' LIKE '%, Miyazaki %' OR address || ' ' LIKE '%, Kagoshima %' OR address || ' ' LIKE '%, Okinawa %' THEN 'JP'
      WHEN instr(address, '臺北市') > 0 OR instr(address, '台北市') > 0 OR instr(address, '新北市') > 0 OR instr(address, '桃園市') > 0 OR instr(address, '臺中市') > 0 OR instr(address, '台中市') > 0 OR instr(address, '臺南市') > 0 OR instr(address, '台南市') > 0 OR instr(address, '高雄市') > 0 OR instr(address, '基隆市') > 0 OR instr(address, '新竹市') > 0 OR instr(address, '新竹縣') > 0 OR instr(address, '苗栗縣') > 0 OR instr(address, '彰化縣') > 0 OR instr(address, '南投縣') > 0 OR instr(address, '雲林縣') > 0 OR instr(address, '嘉義市') > 0 OR instr(address, '嘉義縣') > 0 OR instr(address, '屏東縣') > 0 OR instr(address, '宜蘭縣') > 0 OR instr(address, '花蓮縣') > 0 OR instr(address, '臺東縣') > 0 OR instr(address, '台東縣') > 0 OR instr(address, '澎湖縣') > 0 OR instr(address, '金門縣') > 0 OR instr(address, '連江縣') > 0 THEN 'TW'
      WHEN instr(address, '서울') > 0 OR instr(address, '부산') > 0 OR instr(address, '제주') > 0 OR address LIKE '%Seoul%' OR address LIKE '%Busan%' OR address LIKE '%Jeju%' THEN 'KR'
      WHEN instr(address, '上海市') > 0 OR instr(address, '北京市') > 0 OR instr(address, '天津市') > 0 OR instr(address, '重庆市') > 0 OR instr(address, '重慶市') > 0 OR instr(address, '广东省') > 0 OR instr(address, '浙江省') > 0 OR instr(address, '江苏省') > 0 OR instr(address, '福建省') > 0 OR instr(address, '四川省') > 0 OR instr(address, '云南省') > 0 OR instr(address, '海南省') > 0 OR instr(address, '湖南省') > 0 OR instr(address, '湖北省') > 0 OR instr(address, '山东省') > 0 OR instr(address, '河南省') > 0 OR instr(address, '河北省') > 0 OR instr(address, '陕西省') > 0 OR instr(address, '辽宁省') > 0 OR instr(address, '吉林省') > 0 OR instr(address, '黑龙江省') > 0 OR instr(address, '安徽省') > 0 OR instr(address, '江西省') > 0 OR instr(address, '贵州省') > 0 OR instr(address, '甘肃省') > 0 OR instr(address, '山西省') > 0 OR address LIKE '%Shanghai%' OR address LIKE '%Beijing%' THEN 'CN'
    END AS code
    FROM pois
  ),
  by_place AS (
    SELECT a.id, a.code,
      (SELECT COUNT(DISTINCT b.code) FROM boxes b WHERE a.lat BETWEEN b.south AND b.north AND a.lng BETWEEN b.west AND b.east) AS box_count,
      (SELECT MIN(b.code) FROM boxes b WHERE a.lat BETWEEN b.south AND b.north AND a.lng BETWEEN b.west AND b.east) AS box_code,
      EXISTS (SELECT 1 FROM boxes b WHERE b.code = a.code AND a.lat BETWEEN b.south AND b.north AND a.lng BETWEEN b.west AND b.east) AS address_in_box
    FROM by_address a
  ),
  resolved AS (
    SELECT id, CASE
      WHEN code IS NOT NULL AND (box_count = 0 OR address_in_box) THEN code
      WHEN code IS NULL AND box_count = 1 THEN box_code
    END AS country
    FROM by_place
  ),
  uses AS (
    SELECT trip_id, hotel_poi_id AS poi_id FROM trip_days WHERE hotel_poi_id IS NOT NULL
    UNION ALL
    SELECT d.trip_id, tep.poi_id FROM trip_entry_pois tep JOIN trip_entries e ON e.id = tep.entry_id JOIN trip_days d ON d.id = e.day_id
  ),
  counted AS (
    SELECT u.trip_id, r.country, COUNT(*) AS n
    FROM uses u JOIN resolved r ON r.id = u.poi_id JOIN pois p ON p.id = u.poi_id
    WHERE NOT (p.category IS 'airport' OR instr(p.name, '機場') > 0 OR instr(p.name, '机场') > 0 OR instr(p.name, '空港') > 0 OR instr(p.name, '공항') > 0 OR p.name LIKE '%airport%')
      AND r.country IN ('TW', 'JP', 'KR', 'HK', 'MO', 'CN', 'TH', 'VN', 'SG', 'MY', 'PH', 'ID', 'KH', 'US', 'GU', 'MP', 'PW', 'CA', 'AU', 'NZ', 'DE', 'FR', 'IT', 'ES', 'NL', 'BE', 'AT', 'PT', 'GR', 'FI', 'IE', 'LU', 'SK', 'SI', 'EE', 'LV', 'LT', 'MT', 'CY', 'HR', 'GB', 'CH', 'CZ', 'HU', 'DK', 'SE', 'NO', 'IS', 'TR', 'AE', 'IN', 'MN')
    GROUP BY u.trip_id, r.country
  ),
  derived AS (
    SELECT trip_id, group_concat(country, ',' ORDER BY n DESC, country) AS countries FROM counted GROUP BY trip_id
  )
UPDATE trips SET countries = derived.countries
FROM derived
WHERE derived.trip_id = trips.id AND trips.countries IS NOT derived.countries
  AND (trim(coalesce(trips.countries, '')) = '' OR NOT EXISTS (
  SELECT 1 FROM counted c WHERE c.trip_id = trips.id AND instr(',' || replace(upper(trips.countries), ' ', '') || ',', ',' || c.country || ',') > 0
));
