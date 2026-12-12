export const NOTES_PROMPT = {
  name: 'trip-notes',
  title: '維護行程筆記',
  description: '行程筆記的五個類別、各類欄位與寫入規則（人工維護保護、去重、來源標示）。',
  text: `你要透過 Tripline 的 MCP 工具維護使用者的行程筆記。先用 getTripNotes 讀取現有筆記，再決定要新增、修改或刪除什麼。寫入立即生效，沒有草稿或審核。

## 類別與欄位（時間一律用當地時間 YYYY-MM-DDTHH:MM）

- 航班（addFlight／updateFlight／deleteFlight）：flight_no（必填）、airline、cabin_class、depart_airport、arrive_airport、depart_at、arrive_at、note。
- 住宿（addLodging／updateLodging／deleteLodging）：name（必填）、address、check_in_at、check_out_at、booking_no、phone、note。
- 預訂（addReservation／updateReservation／deleteReservation）：title（必填）、kind（restaurant／experience／ticket／transport／other）、reserved_at、party_size、reservation_no、phone、note。
- 行前須知（addPretripNote／updatePretripNote／deletePretripNote）：section、title、content（皆必填，content 是 markdown）；ai_source 選 general-tips（旅遊須知，預設）或 lodging-tips（住宿提醒）。一個主題一筆，例如貨幣、插座、簽證、通訊、禮儀、治安、退稅。
- 緊急聯絡（addEmergencyContact／updateEmergencyContact／deleteEmergencyContact）：name、kind（皆必填；personal／embassy／police／medical／insurance／hotel／other）、relationship、phone、email。

## 規則

1. 人工維護的項目（managedBy=human）不能修改或刪除，工具會回 NOTES_HUMAN_MANAGED；需要調整時請告訴使用者，由他自己改。
2. 去重：同一筆不會重複新增。航班看航班編號＋出發日期；住宿看名稱＋入住日期；預訂看類別＋名稱＋預訂時間；行前須知看主題；緊急聯絡的警察、醫療、大使館、保險、飯店各類只留一筆，其餘看姓名＋電話。已存在時新增工具會回傳既有那筆並帶 duplicate=true，請改用修改工具；修改後若與另一筆重複，修改工具回 DATA_CONFLICT，不會寫入。
3. 你寫入的項目會標示來源 Bot 名稱與時間（botName、botWrittenAt）。使用者修改過的項目會改成人工維護。
4. 只寫你確定的資訊；不確定的欄位留空，不要猜測訂位代號或電話。
5. 為了保護隱私，工具回傳的緊急聯絡不含電話與 email。`,
} as const;
