require('dotenv').config()
const TelegramApi = require('node-telegram-bot-api')
const supabase = require('./supabase')
const dayjs = require('dayjs')

const bot = new TelegramApi(process.env.BOT_TOKEN, { polling: true })

bot.setMyCommands([
    { command: "/find_taxi", description: "Find a taxi to go home" },
])

// ---------------- SESSIONS ----------------
const userSessions = new Map()

function getSession(chatId) {
    if (!userSessions.has(chatId)) {
        userSessions.set(chatId, {
            warehouse: null,
            warehouse_address: null,
            lastMessages: []
        })
    }
    return userSessions.get(chatId)
}

// ---------------- HELPERS ----------------
async function safeDelete(chatId, messageId) {
    try {
        if (!messageId) return
        await bot.deleteMessage(chatId, messageId)
    } catch (e) {}
}

async function clearMessages(chatId, session) {
    for (const msgId of session.lastMessages) {
        await safeDelete(chatId, msgId)
    }
    session.lastMessages = []
}

// ---------------- COMMAND ----------------
bot.on('message', async (message) => {
    const text = message.text
    const chat_id = message.chat.id
    const chat_type = message.chat.type

    if (!text) return

    console.log(
        `[${chat_type}] [${dayjs(message.date * 1000).format('YYYY-MM-DD HH:mm:ss')}] ${message.from.username}: ${text}`
    )

    if ((chat_type === 'group' || chat_type === 'supergroup') && text.startsWith('/find_taxi')) {
        const session = getSession(chat_id)

        session.warehouse = null
        session.warehouse_address = null

        await clearMessages(chat_id, session)

        const { data: warehouses } = await supabase
            .from('warehouses')
            .select('*')

        if (!warehouses) return

        const inline_keyboard = warehouses.map(w => [{
            text: w.title,
            callback_data: `warehouse_${w.id}`
        }])

        const msg = await bot.sendMessage(chat_id, '📦 Select a warehouse:', {
            reply_markup: { inline_keyboard }
        })

        session.lastMessages.push(msg.message_id)
    }
})

// ---------------- CALLBACKS ----------------
bot.on('callback_query', async (query) => {
    const chat_id = query.message.chat.id
    const message_id = query.message.message_id
    const employee = query.from
    const data = query.data

    const session = getSession(chat_id)

    try {

        // ---------------- WAREHOUSE ----------------
        if (data.startsWith('warehouse_')) {
            const warehouse_id = data.split('_')[1]

            const { data: warehouse } = await supabase
                .from('warehouses')
                .select('*')
                .eq('id', warehouse_id)
                .single()

            session.warehouse = warehouse.title
            session.warehouse_address = warehouse.address

            await clearMessages(chat_id, session)

            const msg1 = await bot.sendMessage(
                chat_id,
                `📦 Selected warehouse: ${warehouse.title}`
            )

            const msg2 = await bot.sendMessage(
                chat_id,
                '👥 How many passengers?',
                {
                    reply_markup: {
                        inline_keyboard: [[
                            { text: "1", callback_data: "persons_1" },
                            { text: "2", callback_data: "persons_2" },
                            { text: "3", callback_data: "persons_3" },
                            { text: "4", callback_data: "persons_4" },
                        ]]
                    }
                }
            )

            session.lastMessages.push(msg1.message_id, msg2.message_id)

            await bot.answerCallbackQuery(query.id)
            return
        }

        // ---------------- PERSONS ----------------
        if (data.startsWith('persons_')) {
            const person_value = Number(data.split('_')[1])

            await clearMessages(chat_id, session)

            const loading = await bot.sendMessage(
                chat_id,
                '⏳ Creating your ride request...'
            )

            session.lastMessages.push(loading.message_id)

            const { data: request, error } = await supabase
                .from('taxi_requests')
                .insert({
                    first_name: employee.first_name,
                    last_name: employee.last_name,
                    username: employee.username,
                    user_id: employee.id,
                    person_value,
                    warehouse: session.warehouse,
                    warehouse_address: session.warehouse_address,
                    isOpen: true,
                    assigned_id: null
                })
                .select()
                .single()

            if (error) {
                await bot.sendMessage(chat_id, `Error: ${error.message}`)
                return bot.answerCallbackQuery(query.id)
            }

            await clearMessages(chat_id, session)

            const msg = await bot.sendMessage(
                chat_id,
                `
🚖 <b>Ride Request Created</b>

👤 Created By: ${employee.first_name} ${employee.last_name} [${employee.username}]
👥 Passengers: ${person_value}

🏭 Warehouse: ${session.warehouse} - ${session.warehouse_address}

🚗 Driver: <i>Not assigned</i>
🟡 Status: Waiting for driver
                          `,
                {
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [[
                            {
                                text: '✅ Accept Ride',
                                callback_data: `accept_request_${request.id}`
                            }
                        ]]
                    }
                }
            )

            await bot.answerCallbackQuery(query.id)
            return
        }

        // ---------------- ACCEPT REQUEST ----------------
        if (data.startsWith('accept_request_')) {
            const requestId = data.split('_')[2]

            const { data: request } = await supabase
                .from('taxi_requests')
                .select('*')
                .eq('id', requestId)
                .single()

            if (!request.isOpen) {
                return bot.answerCallbackQuery(query.id, {
                    text: 'Already taken'
                })
            }

            const { data: updated, error } = await supabase
                .from('taxi_requests')
                .update({
                    assigned_first_name: employee.first_name,
                    assigned_last_name: employee.last_name,
                    assigned_username: employee.username,
                    assigned_id: employee.id,
                    assigned_time: dayjs().toISOString(),
                    isOpen: false
                })
                .eq('id', requestId)
                .select()
                .single()

            if (error) {
                return bot.answerCallbackQuery(query.id, {
                    text: 'Error'
                })
            }

            await bot.editMessageText(
                `
🚖 <b>Ride Request #${requestId}</b>

👤 Created By: ${updated.first_name} ${updated.last_name} [${updated.username}]
👥 Passengers: ${updated.person_value}

🏭 Warehouse: ${updated.warehouse} - ${updated.warehouse_address}

🚗 Driver: ${updated.assigned_first_name} ${updated.assigned_last_name} [${updated.assigned_username}]
🟢 Status: Accepted
    `,
                {
                    chat_id,
                    message_id,
                    parse_mode: 'HTML'
                }
            )

            return bot.answerCallbackQuery(query.id, {
                text: 'Ride accepted'
            })
        }

    } catch (err) {
        console.error(err)
        return bot.answerCallbackQuery(query.id, {
            text: 'Unexpected error'
        })
    }
})
