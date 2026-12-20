export interface Currency {
  code: string;
  name: string;
  decimals: 0 | 2;
  countries: string[];
}

export const CURRENCIES: readonly Currency[] = [
  { code: 'TWD', name: '新台幣', decimals: 0, countries: ['TW'] },
  { code: 'JPY', name: '日圓', decimals: 0, countries: ['JP'] },
  { code: 'KRW', name: '韓元', decimals: 0, countries: ['KR'] },
  { code: 'HKD', name: '港幣', decimals: 2, countries: ['HK'] },
  { code: 'MOP', name: '澳門幣', decimals: 2, countries: ['MO'] },
  { code: 'CNY', name: '人民幣', decimals: 2, countries: ['CN'] },
  { code: 'THB', name: '泰銖', decimals: 2, countries: ['TH'] },
  { code: 'VND', name: '越南盾', decimals: 0, countries: ['VN'] },
  { code: 'SGD', name: '新加坡幣', decimals: 2, countries: ['SG'] },
  { code: 'MYR', name: '馬來西亞令吉', decimals: 2, countries: ['MY'] },
  { code: 'PHP', name: '菲律賓披索', decimals: 2, countries: ['PH'] },
  { code: 'IDR', name: '印尼盾', decimals: 0, countries: ['ID'] },
  { code: 'KHR', name: '柬埔寨瑞爾', decimals: 0, countries: ['KH'] },
  { code: 'USD', name: '美元', decimals: 2, countries: ['US', 'GU', 'MP', 'PW'] },
  { code: 'CAD', name: '加幣', decimals: 2, countries: ['CA'] },
  { code: 'AUD', name: '澳幣', decimals: 2, countries: ['AU'] },
  { code: 'NZD', name: '紐幣', decimals: 2, countries: ['NZ'] },
  {
    code: 'EUR',
    name: '歐元',
    decimals: 2,
    countries: ['DE', 'FR', 'IT', 'ES', 'NL', 'BE', 'AT', 'PT', 'GR', 'FI', 'IE', 'LU', 'SK', 'SI', 'EE', 'LV', 'LT', 'MT', 'CY', 'HR'],
  },
  { code: 'GBP', name: '英鎊', decimals: 2, countries: ['GB'] },
  { code: 'CHF', name: '瑞士法郎', decimals: 2, countries: ['CH'] },
  { code: 'CZK', name: '捷克克朗', decimals: 0, countries: ['CZ'] },
  { code: 'HUF', name: '匈牙利福林', decimals: 0, countries: ['HU'] },
  { code: 'DKK', name: '丹麥克朗', decimals: 2, countries: ['DK'] },
  { code: 'SEK', name: '瑞典克朗', decimals: 0, countries: ['SE'] },
  { code: 'NOK', name: '挪威克朗', decimals: 0, countries: ['NO'] },
  { code: 'ISK', name: '冰島克朗', decimals: 0, countries: ['IS'] },
  { code: 'TRY', name: '土耳其里拉', decimals: 2, countries: ['TR'] },
  { code: 'AED', name: '阿聯迪拉姆', decimals: 2, countries: ['AE'] },
  { code: 'INR', name: '印度盧比', decimals: 2, countries: ['IN'] },
  { code: 'MNT', name: '蒙古圖格里克', decimals: 0, countries: ['MN'] },
];

const CODES = new Set(CURRENCIES.map((c) => c.code));

export const DEFAULT_HOME_CURRENCY = 'TWD';

export function isSupportedCurrency(code: unknown): code is string {
  return typeof code === 'string' && CODES.has(code);
}

export const RATE_PATTERN = /^(0|[1-9]\d{0,11})(\.\d{1,8})?$/;

export function isValidRate(value: unknown): value is string {
  return typeof value === 'string' && RATE_PATTERN.test(value) && /[1-9]/.test(value);
}
