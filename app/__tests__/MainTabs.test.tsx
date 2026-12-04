import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { NavigationContainer, useNavigation, type NavigationProp } from '@react-navigation/native';
import { useEffect, useState } from 'react';
import { Pressable, TextInput, View } from 'react-native';
import { createMainTabNavigator, useMainTabReady, type MainTabParamList } from '../src/navigation/MainTabs';

const Tabs = createMainTabNavigator<MainTabParamList>();
const mounted = jest.fn();
const unmounted = jest.fn();
const titles = { Home: '首页', Ledger: '账单', AiChat: '小禾', ImportBills: '导入' } as const;
const names = Object.keys(titles) as (keyof MainTabParamList)[];

function Fixture({ name }: { name: keyof MainTabParamList }) {
  const navigation = useNavigation<NavigationProp<MainTabParamList>>();
  const [ready, setReady] = useState(false);
  const [draft, setDraft] = useState('');
  useMainTabReady('Home', name === 'Home' && ready);
  useMainTabReady('Ledger', name === 'Ledger' && ready);
  useEffect(() => {
    mounted(name);
    return () => { unmounted(name); };
  }, [name]);

  return <View>
    <TextInput accessibilityLabel={`${titles[name]}的输入`} accessibilityHint="输入测试草稿" value={draft} onChangeText={setDraft} />
    <Pressable accessibilityRole="button" accessibilityLabel={`${titles[name]}就绪`} accessibilityHint="完成当前页面加载"
      onPress={() => setReady(true)} />
    {names.map(tab => <Pressable key={tab} accessibilityRole="button" accessibilityLabel={titles[tab]} accessibilityHint="切换页面"
      onPress={() => navigation.navigate(tab)} />)}
  </View>;
}

function Home() { return <Fixture name="Home" />; }
function Ledger() { return <Fixture name="Ledger" />; }
function Chat() { return <Fixture name="AiChat" />; }
function Import() { return <Fixture name="ImportBills" />; }

function app(session: string) {
  return <NavigationContainer key={session}>
    <Tabs.Navigator initialRouteName="Home" backBehavior="history">
      <Tabs.Screen name="Home" component={Home} />
      <Tabs.Screen name="Ledger" component={Ledger} />
      <Tabs.Screen name="AiChat" component={Chat} />
      <Tabs.Screen name="ImportBills" component={Import} />
    </Tabs.Navigator>
  </NavigationContainer>;
}

beforeEach(() => {
  mounted.mockClear();
  unmounted.mockClear();
});

it('先完成首页，再准备账单。主动切页可抢先打开且四页只挂载一次', async () => {
  const view = await render(app('first'));
  expect(mounted.mock.calls).toEqual([['Home']]);
  await fireEvent.press(view.getByRole('button', { name: '首页就绪' }));
  await waitFor(() => expect(mounted.mock.calls).toEqual([['Home'], ['Ledger']]));
  expect(view.queryByLabelText('账单的输入')).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '导入' }));
  expect(view.getByLabelText('导入的输入')).toBeOnTheScreen();
  expect(mounted).not.toHaveBeenCalledWith('AiChat');
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  await fireEvent.changeText(view.getByLabelText('账单的输入'), '当前筛选');
  await fireEvent.press(view.getByRole('button', { name: '账单就绪' }));
  await waitFor(() => expect(mounted).toHaveBeenCalledWith('AiChat'));
  await fireEvent.press(view.getByRole('button', { name: '小禾' }));
  await fireEvent.press(view.getByRole('button', { name: '首页' }));
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  expect(view.getByDisplayValue('当前筛选')).toBeOnTheScreen();
  expect(mounted.mock.calls).toEqual([['Home'], ['Ledger'], ['ImportBills'], ['AiChat']]);
  expect(unmounted).not.toHaveBeenCalled();

  await view.rerender(app('second'));
  expect(unmounted.mock.calls.map(([name]) => name).sort()).toEqual([...names].sort());
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  expect(view.queryByDisplayValue('当前筛选')).toBeNull();
});
