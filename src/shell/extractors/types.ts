export interface ExtractedTest {
  readonly id: string;
  readonly assertions: number;
  /** Оригінал помічено skip/todo: у перенесенні такий тест G3 відхилить, тож людина має вирішити, що з ним. */
  readonly skipped: boolean;
  readonly file: string;
}

/** Стек-нейтральний витягувач тестів оригіналу; id і лічильник тверджень мають збігатися з тим, що перевіряє checkPortedTests. */
export interface TestExtractor {
  readonly name: string;
  /** Шлях відносно кореня тестів. */
  accepts(relPath: string): boolean;
  extract(relPath: string, source: string): ExtractedTest[];
}
